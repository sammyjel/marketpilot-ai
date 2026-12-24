import { AppError } from '@/lib/errors';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import type { PlanTier } from '@/lib/plans';
// These adapters import only TYPES from this module, so the cycle is erased at
// compile time and there is no runtime import loop.
import { PaystackBillingProvider } from './paystack';
import { FlutterwaveBillingProvider } from './flutterwave';

export type CheckoutSession = {
  /** Where to send the browser. Null when the change applied immediately. */
  url: string | null;
  externalId: string | null;
  appliedImmediately: boolean;
};

export type BillingCustomer = {
  externalCustomerId: string;
  externalSubscriptionId: string | null;
  planTier: PlanTier;
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'incomplete';
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
};

export type WebhookResult = {
  handled: boolean;
  organizationId?: string;
  planTier?: PlanTier;
  status?: BillingCustomer['status'];
  currentPeriodEnd?: Date;
  /**
   * The processor's id for the subscription, when the event carries one.
   *
   * Needed because some processors only reveal the handle required to cancel
   * once, in the event that creates the subscription. If it is not persisted
   * then, a later cancellation has nothing to call with.
   */
  externalSubscriptionId?: string;
};

/**
 * What the processor itself says about one transaction.
 *
 * Every field here is read from the PROCESSOR's record, never from the browser.
 * The customer controls every byte of the redirect URL they come back on, so a
 * plan tier taken from a query string would be a free upgrade for anyone able
 * to edit one.
 */
export type TransactionVerification = {
  /** True only when the processor confirms the money actually arrived. */
  settled: boolean;
  organizationId?: string;
  planTier?: PlanTier;
  /** Amount actually paid, in major units, for checking against the price. */
  amountPaid?: number;
  currency?: string;
  currentPeriodEnd?: Date;
  externalSubscriptionId?: string;
  /** Why it was not settled. For the log only — never shown to a customer. */
  reason?: string;
};

/**
 * Billing contract. The application never imports a payment SDK directly, so
 * swapping Stripe for another processor is a single adapter.
 */
export interface BillingProvider {
  readonly name: string;
  isConfigured(): boolean;

  createCheckout(input: {
    organizationId: string;
    planTier: PlanTier;
    customerEmail: string;
    successUrl: string;
    cancelUrl: string;
    existingCustomerId?: string | null;
  }): Promise<CheckoutSession>;

  /** Hosted page where a customer manages payment details and cancellation. */
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;

  cancelSubscription(subscriptionId: string): Promise<void>;

  verifyWebhook(payload: string, signature: string | null): Promise<WebhookResult>;

  /**
   * Asks the processor directly whether a transaction completed.
   *
   * This is the SECOND confirmation channel, used when the customer returns
   * from checkout. The webhook is the first. A flow with only one channel
   * takes a customer's money and leaves them on their old plan every time that
   * channel is quiet — which is not hypothetical: a sister project lost an
   * order exactly that way on 22 October 2026, when no webhook arrived at all.
   */
  verifyTransaction(reference: string): Promise<TransactionVerification>;
}

/**
 * Development billing.
 *
 * Plan changes apply immediately and no money moves. It is clearly labelled in
 * the UI so a plan change in development is never mistaken for a real payment.
 */
export class MockBillingProvider implements BillingProvider {
  readonly name = 'mock';

  isConfigured(): boolean {
    return true;
  }

  async createCheckout(input: { organizationId: string; planTier: PlanTier }): Promise<CheckoutSession> {
    logger.info('billing.mock_plan_change', { organizationId: input.organizationId, planTier: input.planTier });
    return { url: null, externalId: `mock_sub_${input.organizationId.slice(0, 8)}`, appliedImmediately: true };
  }

  async createPortalSession(): Promise<{ url: string }> {
    throw new AppError(
      'provider_unavailable',
      'No payment provider is configured, so there is no billing portal. Plan changes apply immediately in this environment.',
    );
  }

  async cancelSubscription(): Promise<void> {
    // Nothing external to cancel.
  }

  async verifyWebhook(): Promise<WebhookResult> {
    return { handled: false };
  }

  async verifyTransaction(): Promise<TransactionVerification> {
    // Mock checkout applies the plan inline and never sends the browser away,
    // so there is no transaction to come back and confirm.
    return { settled: false, reason: 'the mock provider has no transactions' };
  }
}

const STRIPE_API = 'https://api.stripe.com/v1';

/**
 * Stripe adapter.
 *
 * Uses the REST API over fetch rather than the SDK, which keeps the serverless
 * bundle small and avoids a hard dependency on one processor's client library.
 */
export class StripeBillingProvider implements BillingProvider {
  readonly name = 'stripe';

  constructor(
    private readonly secretKey: string | undefined,
    private readonly webhookSecret: string | undefined,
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

  private async call<T>(path: string, body: URLSearchParams): Promise<T> {
    const response = await fetch(`${STRIPE_API}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.assertKey()}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    if (!response.ok) {
      const text = await response.text();
      logger.error('billing.stripe_error', { path, status: response.status, body: text.slice(0, 300) });
      throw new AppError('provider_unavailable', 'The payment provider rejected that request. Please try again.', {
        retryable: response.status >= 500,
      });
    }

    return (await response.json()) as T;
  }

  /** Reads one object back. `call` only posts, and retrieval needs a GET. */
  private async get<T>(path: string): Promise<T> {
    const response = await fetch(`${STRIPE_API}${path}`, {
      headers: { authorization: `Bearer ${this.assertKey()}` },
    });

    if (!response.ok) {
      const text = await response.text();
      logger.error('billing.stripe_error', { path, status: response.status, body: text.slice(0, 300) });
      throw new AppError('provider_unavailable', 'The payment provider could not be reached. Please try again.', {
        retryable: response.status >= 500,
      });
    }

    return (await response.json()) as T;
  }

  async createCheckout(input: {
    organizationId: string;
    planTier: PlanTier;
    customerEmail: string;
    successUrl: string;
    cancelUrl: string;
    existingCustomerId?: string | null;
  }): Promise<CheckoutSession> {
    // Price ids are configured per plan in the processor dashboard and passed
    // through the environment, so plan pricing is not hard-coded here.
    const priceId = process.env[`STRIPE_PRICE_${input.planTier.toUpperCase()}`];
    if (!priceId) {
      throw new AppError(
        'provider_unavailable',
        `No price is configured for the ${input.planTier} plan. Set STRIPE_PRICE_${input.planTier.toUpperCase()}.`,
      );
    }

    const body = new URLSearchParams({
      mode: 'subscription',
      'line_items[0][price]': priceId,
      'line_items[0][quantity]': '1',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      client_reference_id: input.organizationId,
      'metadata[organizationId]': input.organizationId,
      'metadata[planTier]': input.planTier,
    });

    if (input.existingCustomerId) body.set('customer', input.existingCustomerId);
    else body.set('customer_email', input.customerEmail);

    const session = await this.call<{ id: string; url: string }>('/checkout/sessions', body);
    return { url: session.url, externalId: session.id, appliedImmediately: false };
  }

  async createPortalSession(input: { customerId: string; returnUrl: string }): Promise<{ url: string }> {
    const session = await this.call<{ url: string }>(
      '/billing_portal/sessions',
      new URLSearchParams({ customer: input.customerId, return_url: input.returnUrl }),
    );
    return { url: session.url };
  }

  async cancelSubscription(subscriptionId: string): Promise<void> {
    await this.call(`/subscriptions/${subscriptionId}`, new URLSearchParams({ cancel_at_period_end: 'true' }));
  }

  /**
   * Verifies the webhook signature before trusting anything in the payload —
   * without this, anyone could post a fake "subscription upgraded" event.
   */
  async verifyWebhook(payload: string, signature: string | null): Promise<WebhookResult> {
    if (!this.webhookSecret || !signature) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const parts = Object.fromEntries(
      signature.split(',').map((pair) => pair.split('=') as [string, string]),
    ) as { t?: string; v1?: string };

    if (!parts.t || !parts.v1) throw new AppError('forbidden', 'This webhook could not be verified.');

    // Reject replays of an old, validly-signed event.
    const ageSeconds = Math.abs(Date.now() / 1000 - Number(parts.t));
    if (!Number.isFinite(ageSeconds) || ageSeconds > 300) {
      throw new AppError('forbidden', 'This webhook has expired.');
    }

    const expected = createHmac('sha256', this.webhookSecret).update(`${parts.t}.${payload}`).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(parts.v1);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new AppError('forbidden', 'This webhook could not be verified.');
    }

    const event = JSON.parse(payload) as {
      type: string;
      data: {
        object: {
          metadata?: Record<string, string>;
          client_reference_id?: string;
          status?: string;
          current_period_end?: number;
        };
      };
    };

    const object = event.data.object;
    const organizationId = object.metadata?.['organizationId'] ?? object.client_reference_id;
    if (!organizationId) return { handled: false };

    const statusMap: Record<string, BillingCustomer['status']> = {
      trialing: 'trialing',
      active: 'active',
      past_due: 'past_due',
      canceled: 'canceled',
      incomplete: 'incomplete',
    };

    switch (event.type) {
      case 'checkout.session.completed':
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        return {
          handled: true,
          organizationId,
          planTier: (object.metadata?.['planTier'] as PlanTier) ?? 'starter',
          status: statusMap[object.status ?? 'active'] ?? 'active',
          ...(object.current_period_end
            ? { currentPeriodEnd: new Date(object.current_period_end * 1000) }
            : {}),
        };

      case 'customer.subscription.deleted':
        return { handled: true, organizationId, planTier: 'free', status: 'canceled' };

      default:
        return { handled: false };
    }
  }

  async verifyTransaction(reference: string): Promise<TransactionVerification> {
    const session = await this.get<{
      payment_status?: string;
      amount_total?: number;
      currency?: string;
      subscription?: string | null;
      client_reference_id?: string | null;
      metadata?: Record<string, string> | null;
    }>(`/checkout/sessions/${encodeURIComponent(reference)}`);

    // 'no_payment_required' covers a fully-discounted session, which is still
    // a completed checkout.
    if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') {
      return { settled: false, reason: `payment_status ${session.payment_status ?? 'missing'}` };
    }

    const organizationId = session.metadata?.['organizationId'] ?? session.client_reference_id ?? undefined;

    return {
      settled: true,
      ...(organizationId ? { organizationId } : {}),
      ...(session.metadata?.['planTier'] ? { planTier: session.metadata['planTier'] as PlanTier } : {}),
      // Stripe reports totals in the currency's smallest unit.
      ...(typeof session.amount_total === 'number' ? { amountPaid: session.amount_total / 100 } : {}),
      ...(session.currency ? { currency: session.currency.toUpperCase() } : {}),
      ...(session.subscription ? { externalSubscriptionId: session.subscription } : {}),
    };
  }
}

let cached: BillingProvider | undefined;

export function billing(): BillingProvider {
  if (cached) return cached;
  const config = env();

  // Mock wins whenever external services are stubbed or no secret is present,
  // so a misconfigured deployment degrades to "no money moves" rather than
  // half-attempting a real charge.
  if (config.MOCK_EXTERNAL_SERVICES || config.BILLING_PROVIDER === 'mock' || !config.BILLING_SECRET) {
    cached = new MockBillingProvider();
    return cached;
  }

  switch (config.BILLING_PROVIDER) {
    case 'paystack':
      cached = new PaystackBillingProvider(config.BILLING_SECRET, config.BILLING_CURRENCY);
      break;
    case 'flutterwave':
      cached = new FlutterwaveBillingProvider(
        config.BILLING_SECRET,
        config.BILLING_WEBHOOK_SECRET,
        config.BILLING_CURRENCY,
      );
      break;
    default:
      cached = new StripeBillingProvider(config.BILLING_SECRET, config.BILLING_WEBHOOK_SECRET);
  }

  return cached;
}

export function isMockBilling(): boolean {
  return billing().name === 'mock';
}

/**
 * Which request header carries this processor's webhook authentication.
 *
 * Each processor names it differently, and reading the wrong header means
 * every webhook fails verification — so the mapping lives next to the
 * adapters instead of being hard-coded in the route.
 */
export const WEBHOOK_SIGNATURE_HEADERS: Record<string, string> = {
  stripe: 'stripe-signature',
  paystack: 'x-paystack-signature',
  flutterwave: 'verif-hash',
  mock: 'x-mock-signature',
};

export function webhookSignatureHeader(): string {
  return WEBHOOK_SIGNATURE_HEADERS[billing().name] ?? 'stripe-signature';
}
