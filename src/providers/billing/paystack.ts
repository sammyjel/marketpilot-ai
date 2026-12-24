import { AppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { planFor, toSubunits, type BillingCurrency, type PlanTier } from '@/lib/plans';
import type {
  BillingCustomer,
  BillingProvider,
  CheckoutSession,
  TransactionVerification,
  WebhookResult,
} from './index';

const PAYSTACK_API = 'https://api.paystack.co';

/**
 * Paystack adapter — the route to Nigerian cards.
 *
 * This exists because Stripe is unavailable to a merchant without a US or EU
 * entity, which leaves a working product unable to take a single naira. Paystack
 * settles to a Nigerian bank account and accepts the cards Nigerian customers
 * actually hold, so it is the difference between this app earning and not.
 *
 * Two Paystack-specific facts shape the code below, and both are the kind that
 * silently corrupt a payment flow if assumed wrong:
 *
 *   1. Amounts are in SUBUNITS (kobo). ₦7,500 is sent as 750000. Sending the
 *      major-unit figure charges the customer ₦75.
 *   2. Cancelling needs BOTH the subscription code and the `email_token`, and
 *      the token only ever arrives in the `subscription.create` webhook. The
 *      shared BillingProvider interface passes a single id to
 *      `cancelSubscription`, so the two are packed into that one field. See
 *      `packSubscriptionRef`.
 */
export class PaystackBillingProvider implements BillingProvider {
  readonly name = 'paystack';

  constructor(
    private readonly secretKey: string | undefined,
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

  private async call<T>(path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<T> {
    const response = await fetch(`${PAYSTACK_API}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${this.assertKey()}`,
        'content-type': 'application/json',
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });

    const text = await response.text();

    if (!response.ok) {
      logger.error('billing.paystack_error', { path, status: response.status, body: text.slice(0, 300) });
      throw new AppError('provider_unavailable', 'The payment provider rejected that request. Please try again.', {
        retryable: response.status >= 500,
      });
    }

    const parsed = JSON.parse(text) as { status: boolean; message?: string; data: T };
    if (!parsed.status) {
      logger.error('billing.paystack_declined', { path, message: parsed.message });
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
    // Recurring billing requires a Plan created in the Paystack dashboard; its
    // code is supplied per tier through the environment so prices are not
    // duplicated between this code and the processor.
    const planCode = process.env[`PAYSTACK_PLAN_${input.planTier.toUpperCase()}`];
    if (!planCode) {
      throw new AppError(
        'provider_unavailable',
        `No Paystack plan is configured for the ${input.planTier} plan. Set PAYSTACK_PLAN_${input.planTier.toUpperCase()}.`,
      );
    }

    const amountMajor = planFor(input.planTier).prices[this.currency];

    const data = await this.call<{ authorization_url: string; reference: string }>('/transaction/initialize', {
      method: 'POST',
      body: {
        email: input.customerEmail,
        // Must match the plan's own amount, and must be in kobo.
        amount: String(toSubunits(amountMajor, this.currency)),
        currency: this.currency,
        plan: planCode,
        callback_url: input.successUrl,
        metadata: {
          organizationId: input.organizationId,
          planTier: input.planTier,
          cancel_action: input.cancelUrl,
        },
      },
    });

    return { url: data.authorization_url, externalId: data.reference, appliedImmediately: false };
  }

  /**
   * Paystack's hosted subscription-management page.
   *
   * Unlike Stripe's portal this is per-subscription rather than per-customer,
   * so the packed reference is unpacked to get the subscription code.
   */
  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const { code } = unpackSubscriptionRef(input.customerId);
    const data = await this.call<{ link: string }>(`/subscription/${encodeURIComponent(code)}/manage/link`, {
      method: 'POST',
    });
    return { url: data.link };
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    const { code, token } = unpackSubscriptionRef(subscriptionId);
    if (!token) {
      throw new AppError(
        'provider_unavailable',
        'This subscription cannot be cancelled automatically because its email token was never recorded. Cancel it from the Paystack dashboard.',
      );
    }
    await this.call('/subscription/disable', { method: 'POST', body: { code, token } });
  }

  /**
   * Verifies the `x-paystack-signature` header before trusting the payload.
   *
   * It is a hex HMAC-SHA512 of the EXACT raw request bytes keyed with the
   * secret key — not SHA256, and not over re-serialised JSON. Without this
   * check anyone could post a forged "subscription created" event and award
   * themselves the agency plan.
   */
  async verifyWebhook(payload: string, signature: string | null): Promise<WebhookResult> {
    if (!this.secretKey || !signature) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const expected = createHmac('sha512', this.secretKey).update(payload, 'utf8').digest('hex');

    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const event = JSON.parse(payload) as {
      event: string;
      data: {
        subscription_code?: string;
        email_token?: string;
        status?: string;
        next_payment_date?: string;
        plan?: { plan_code?: string };
        metadata?: Record<string, string> | string;
        customer?: { email?: string };
      };
    };

    const data = event.data;
    // Paystack echoes metadata as an object, but as a JSON string on some
    // event types, so it is normalised rather than assumed.
    const metadata =
      typeof data.metadata === 'string'
        ? (JSON.parse(data.metadata || '{}') as Record<string, string>)
        : (data.metadata ?? {});

    const organizationId = metadata['organizationId'];
    if (!organizationId) {
      logger.warn('billing.paystack_event_without_organization', { event: event.event });
      return { handled: false };
    }

    const planTier = (metadata['planTier'] as PlanTier) ?? 'starter';

    switch (event.event) {
      case 'charge.success':
      case 'subscription.create': {
        const periodEnd = data.next_payment_date ? new Date(data.next_payment_date) : undefined;
        return {
          handled: true,
          organizationId,
          planTier,
          status: 'active',
          ...(periodEnd && !Number.isNaN(periodEnd.getTime()) ? { currentPeriodEnd: periodEnd } : {}),
          // Packed so a later cancellation has both halves it needs.
          ...(data.subscription_code
            ? { externalSubscriptionId: packSubscriptionRef(data.subscription_code, data.email_token) }
            : {}),
        };
      }

      case 'invoice.payment_failed':
        return { handled: true, organizationId, planTier, status: 'past_due' };

      // `not_renew` means it stays active until the period ends; the plan is
      // therefore unchanged here and only `disable` drops them to free.
      case 'subscription.not_renew':
        return { handled: true, organizationId, planTier, status: 'active' };

      case 'subscription.disable':
        return { handled: true, organizationId, planTier: 'free', status: 'canceled' };

      default:
        return { handled: false };
    }
  }

  /**
   * Confirms one transaction straight from Paystack.
   *
   * Note what is deliberately NOT returned: a subscription reference. Paystack
   * reveals the `email_token` needed to cancel only in the `subscription.create`
   * webhook, so a verification can never produce a cancellable handle. Leaving
   * it unset means a stored one is not overwritten with something useless.
   */
  async verifyTransaction(reference: string): Promise<TransactionVerification> {
    const data = await this.call<{
      status?: string;
      amount?: number;
      currency?: string;
      paid_at?: string | null;
      metadata?: Record<string, string> | string | null;
    }>(`/transaction/verify/${encodeURIComponent(reference)}`, { method: 'GET' });

    if (data.status !== 'success') {
      return { settled: false, reason: `transaction status ${data.status ?? 'missing'}` };
    }

    // Same shape-shifting metadata as the webhook: an object on some responses,
    // a JSON string on others.
    let metadata: Record<string, string> = {};
    try {
      metadata =
        typeof data.metadata === 'string'
          ? (JSON.parse(data.metadata || '{}') as Record<string, string>)
          : (data.metadata ?? {});
    } catch {
      metadata = {};
    }

    const organizationId = metadata['organizationId'];
    if (!organizationId) {
      return { settled: false, reason: 'transaction carried no organization' };
    }

    return {
      settled: true,
      organizationId,
      ...(metadata['planTier'] ? { planTier: metadata['planTier'] as PlanTier } : {}),
      // Paystack reports kobo; the rest of the app thinks in naira.
      ...(typeof data.amount === 'number' ? { amountPaid: data.amount / 100 } : {}),
      ...(data.currency ? { currency: data.currency.toUpperCase() } : {}),
    };
  }
}

const REF_SEPARATOR = '::';

/**
 * Paystack needs two values to cancel a subscription but the storage column
 * holds one. They are packed together rather than migrating the schema, and
 * unpacking tolerates a bare code so rows written before this existed still
 * read correctly.
 */
export function packSubscriptionRef(code: string, emailToken?: string): string {
  return emailToken ? `${code}${REF_SEPARATOR}${emailToken}` : code;
}

export function unpackSubscriptionRef(ref: string): { code: string; token?: string } {
  const index = ref.indexOf(REF_SEPARATOR);
  if (index === -1) return { code: ref };
  return { code: ref.slice(0, index), token: ref.slice(index + REF_SEPARATOR.length) };
}

export type { BillingCustomer };
