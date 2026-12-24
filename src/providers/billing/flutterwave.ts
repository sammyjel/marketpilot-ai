import { AppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { planFor, type BillingCurrency, type PlanTier } from '@/lib/plans';
import type { BillingProvider, CheckoutSession, TransactionVerification, WebhookResult } from './index';

const FLUTTERWAVE_API = 'https://api.flutterwave.com/v3';

/**
 * Marks a stored reference as a customer email rather than an id.
 *
 * Needed because what must be persisted to cancel a Flutterwave subscription
 * is not an id at all — see `cancelSubscription`. The prefix lets a reference
 * written before that was understood be recognised and reported honestly
 * instead of being passed to the API as if it would work.
 */
const EMAIL_PREFIX = 'email:';

/**
 * Flutterwave adapter — the second Nigerian route, and a hedge.
 *
 * Both gateways are worth having wired because approval is per-account and
 * neither is guaranteed: a merchant can be live on one and still waiting on the
 * other. Switching is then an environment variable rather than a code change.
 *
 * Three Flutterwave-specific facts, each the opposite of Paystack's:
 *
 *   1. V3 amounts are in MAJOR units. ₦7,500 is sent as 7500, not 750000.
 *      Reusing Paystack's kobo convention here overcharges by 100x.
 *   2. The webhook is authenticated by a SHARED SECRET compared to the
 *      `verif-hash` header — it is NOT an HMAC over the body. There is no
 *      signature to recompute; the header either equals the configured secret
 *      or the request is forged.
 *   3. There is no hosted customer portal.
 */
export class FlutterwaveBillingProvider implements BillingProvider {
  readonly name = 'flutterwave';

  constructor(
    private readonly secretKey: string | undefined,
    private readonly webhookSecret: string | undefined,
    private readonly currency: BillingCurrency = 'NGN',
  ) {}

  isConfigured(): boolean {
    return Boolean(this.secretKey);
  }

  private assertKey(): string {
    if (!this.secretKey) {
      throw new AppError('provider_unavailable', 'Billing is not configured on this installation.');
    }
    return this.secretKey;
  }

  private async call<T>(path: string, init: { method: 'GET' | 'POST' | 'PUT'; body?: unknown }): Promise<T> {
    const response = await fetch(`${FLUTTERWAVE_API}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${this.assertKey()}`,
        'content-type': 'application/json',
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });

    const text = await response.text();

    if (!response.ok) {
      logger.error('billing.flutterwave_error', { path, status: response.status, body: text.slice(0, 300) });
      throw new AppError('provider_unavailable', 'The payment provider rejected that request. Please try again.', {
        retryable: response.status >= 500,
      });
    }

    const parsed = JSON.parse(text) as { status: string; message?: string; data: T };
    if (parsed.status !== 'success') {
      logger.error('billing.flutterwave_declined', { path, message: parsed.message });
      throw new AppError('provider_unavailable', parsed.message ?? 'The payment provider declined that request.');
    }

    return parsed.data;
  }

  async createCheckout(input: {
    organizationId: string;
    planTier: PlanTier;
    customerEmail: string;
    successUrl: string;
    cancelUrl: string;
    existingCustomerId?: string | null;
  }): Promise<CheckoutSession> {
    const planId = process.env[`FLUTTERWAVE_PLAN_${input.planTier.toUpperCase()}`];
    if (!planId) {
      throw new AppError(
        'provider_unavailable',
        `No Flutterwave payment plan is configured for the ${input.planTier} plan. Set FLUTTERWAVE_PLAN_${input.planTier.toUpperCase()}.`,
      );
    }

    // A unique reference per attempt, so a retried checkout is a distinct
    // transaction rather than a duplicate the processor rejects.
    const txRef = `mp_${input.organizationId.slice(0, 8)}_${input.planTier}_${Date.now().toString(36)}`;
    const amountMajor = planFor(input.planTier).prices[this.currency];

    const data = await this.call<{ link: string }>('/payments', {
      method: 'POST',
      body: {
        tx_ref: txRef,
        // MAJOR units for V3 — see the note at the top of this file.
        amount: amountMajor,
        currency: this.currency,
        payment_plan: planId,
        redirect_url: input.successUrl,
        customer: { email: input.customerEmail },
        customizations: { title: 'MarketPilot AI' },
        meta: {
          organizationId: input.organizationId,
          planTier: input.planTier,
        },
      },
    });

    return { url: data.link, externalId: txRef, appliedImmediately: false };
  }

  async createPortalSession(): Promise<{ url: string }> {
    throw new AppError(
      'provider_unavailable',
      'Flutterwave has no hosted billing portal. Cancel from this page and we will stop the subscription for you.',
    );
  }

  /**
   * Cancels by resolving the subscription from the customer's email.
   *
   * The trap this works around: the `id` in a `charge.completed` webhook is the
   * TRANSACTION id, not the subscription id. They are different objects, and
   * calling the cancel endpoint with a transaction id simply fails. Flutterwave
   * only exposes the subscription id through its subscriptions listing, so the
   * email is what gets persisted and the id is looked up when it is needed.
   * Cancellation is rare, so paying for a lookup then is cheaper than calling
   * the API on every successful charge.
   */
  async cancelSubscription(reference: string): Promise<void> {
    const email = reference.startsWith(EMAIL_PREFIX) ? reference.slice(EMAIL_PREFIX.length) : null;

    if (!email) {
      // A bare numeric reference predates this change and is a transaction id,
      // which cannot be cancelled. Say so rather than failing opaquely.
      throw new AppError(
        'provider_unavailable',
        'This subscription cannot be cancelled automatically. Cancel it from the Payment Plans page in the Flutterwave dashboard.',
      );
    }

    const subscriptions = await this.call<Array<{ id: number | string; status?: string }>>(
      `/subscriptions?email=${encodeURIComponent(email)}`,
      { method: 'GET' },
    );

    const active = (Array.isArray(subscriptions) ? subscriptions : []).filter(
      (s) => String(s.status ?? '').toLowerCase() !== 'cancelled',
    );

    if (active.length === 0) {
      logger.info('billing.flutterwave_nothing_to_cancel', { email });
      return;
    }

    // Cancel every active subscription for this customer. A duplicate created
    // by a retried checkout would otherwise keep charging them after they
    // believed they had cancelled, which is the worst failure available here.
    for (const subscription of active) {
      await this.call(`/subscriptions/${encodeURIComponent(String(subscription.id))}/cancel`, {
        method: 'PUT',
      });
    }
  }

  /**
   * Compares the `verif-hash` header against the configured secret.
   *
   * This is a plain shared-secret equality check, so it is done in constant
   * time to avoid leaking the secret a byte at a time through response timing.
   */
  async verifyWebhook(payload: string, signature: string | null): Promise<WebhookResult> {
    if (!this.webhookSecret || !signature) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const { timingSafeEqual } = await import('node:crypto');
    const a = Buffer.from(this.webhookSecret);
    const b = Buffer.from(signature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const event = JSON.parse(payload) as {
      event?: string;
      'event.type'?: string;
      data: {
        status?: string;
        tx_ref?: string;
        meta?: Record<string, string> | null;
        id?: number | string;
        next_due?: string;
        plan?: number | string;
        customer?: { email?: string } | null;
      };
    };

    const kind = event.event ?? event['event.type'] ?? '';
    const data = event.data;
    const meta = data.meta ?? {};
    const organizationId = meta['organizationId'];

    if (!organizationId) {
      logger.warn('billing.flutterwave_event_without_organization', { event: kind });
      return { handled: false };
    }

    const planTier = (meta['planTier'] as PlanTier) ?? 'starter';

    switch (kind) {
      case 'charge.completed':
      case 'charge.success': {
        // Flutterwave posts failed charges to the same endpoint, so the status
        // inside the payload decides, not the event name.
        if (data.status !== 'successful') {
          return { handled: true, organizationId, planTier, status: 'past_due' };
        }
        const periodEnd = data.next_due ? new Date(data.next_due) : undefined;
        // The customer's email is stored, NOT `data.id` — that is the
        // transaction id and cancelling needs the subscription id, which only
        // the subscriptions listing exposes. See `cancelSubscription`.
        const email = data.customer?.email;
        return {
          handled: true,
          organizationId,
          planTier,
          status: 'active',
          ...(periodEnd && !Number.isNaN(periodEnd.getTime()) ? { currentPeriodEnd: periodEnd } : {}),
          ...(email ? { externalSubscriptionId: `${EMAIL_PREFIX}${email}` } : {}),
        };
      }

      case 'subscription.cancelled':
      case 'subscription.canceled':
        return { handled: true, organizationId, planTier: 'free', status: 'canceled' };

      default:
        return { handled: false };
    }
  }

  /**
   * Confirms one transaction straight from Flutterwave.
   *
   * Looked up by OUR reference rather than Flutterwave's transaction id: the
   * redirect carries both, but `tx_ref` is the value this app generated at
   * checkout, so it cannot be pointed at a stranger's payment by editing the
   * URL.
   */
  async verifyTransaction(reference: string): Promise<TransactionVerification> {
    const data = await this.call<{
      status?: string;
      amount?: number;
      currency?: string;
      meta?: Record<string, string> | null;
      customer?: { email?: string } | null;
    }>(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`, { method: 'GET' });

    if (data.status !== 'successful') {
      return { settled: false, reason: `transaction status ${data.status ?? 'missing'}` };
    }

    const organizationId = data.meta?.['organizationId'];
    if (!organizationId) {
      return { settled: false, reason: 'transaction carried no organization' };
    }

    const email = data.customer?.email;

    return {
      settled: true,
      organizationId,
      ...(data.meta?.['planTier'] ? { planTier: data.meta['planTier'] as PlanTier } : {}),
      // V3 reports major units here, matching what was sent at checkout.
      ...(typeof data.amount === 'number' ? { amountPaid: data.amount } : {}),
      ...(data.currency ? { currency: data.currency.toUpperCase() } : {}),
      // Unlike Paystack, the cancellable handle IS derivable here, because it
      // is the customer's email rather than a token shown once.
      ...(email ? { externalSubscriptionId: `${EMAIL_PREFIX}${email}` } : {}),
    };
  }
}
