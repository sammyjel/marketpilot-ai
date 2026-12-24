import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { PLANS, formatPrice, planFor, priceFor, toSubunits } from '@/lib/plans';
import { FlutterwaveBillingProvider } from '@/providers/billing/flutterwave';
import {
  PaystackBillingProvider,
  packSubscriptionRef,
  unpackSubscriptionRef,
} from '@/providers/billing/paystack';

const SECRET = 'sk_test_not_a_real_key_0000000000';
const HASH = 'a-shared-verif-hash-value';

function paystackSign(payload: string, secret = SECRET): string {
  return createHmac('sha512', secret).update(payload, 'utf8').digest('hex');
}

describe('naira pricing', () => {
  it('prices every tier in both currencies', () => {
    for (const plan of PLANS) {
      expect(plan.prices.USD).toBeTypeOf('number');
      expect(plan.prices.NGN).toBeTypeOf('number');
    }
  });

  /**
   * Guards the decision rather than the number: naira is priced for the
   * Nigerian market, not converted from the dollar price. If someone later
   * "fixes" NGN by multiplying USD by an exchange rate, the starter tier lands
   * around ₦40,000 — many times what that market pays for comparable tools —
   * and this fails.
   */
  it('keeps the naira starter price in the range Nigerian SMEs actually pay', () => {
    const starter = priceFor('starter', 'NGN');
    expect(starter).toBeGreaterThan(0);
    expect(starter).toBeLessThanOrEqual(12_000);
  });

  it('orders tiers by price in naira', () => {
    const tiers = ['free', 'starter', 'professional', 'agency'] as const;
    const prices = tiers.map((tier) => priceFor(tier, 'NGN'));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
  });

  // The single most expensive mistake available here: Paystack wants kobo, so
  // ₦7,500 must leave as 750000. Sending 7500 charges the customer ₦75.
  it('converts naira to kobo', () => {
    expect(toSubunits(7_500, 'NGN')).toBe(750_000);
    expect(toSubunits(0, 'NGN')).toBe(0);
    expect(toSubunits(29, 'USD')).toBe(2_900);
  });

  it('formats naira with a symbol and thousands separators', () => {
    expect(formatPrice(20_000, 'NGN')).toBe('₦20,000');
    expect(formatPrice(7_500, 'NGN')).toBe('₦7,500');
    expect(formatPrice(29, 'USD')).toBe('$29');
    expect(formatPrice(0, 'NGN')).toBe('Free');
  });
});

describe('paystack webhook verification', () => {
  const provider = new PaystackBillingProvider(SECRET, 'NGN');

  const body = JSON.stringify({
    event: 'subscription.create',
    data: {
      subscription_code: 'SUB_abc123',
      email_token: 'tok_xyz',
      next_payment_date: '2026-12-05T00:00:00.000Z',
      metadata: { organizationId: 'org_1', planTier: 'starter' },
    },
  });

  it('accepts a correctly signed event', async () => {
    const result = await provider.verifyWebhook(body, paystackSign(body));
    expect(result.handled).toBe(true);
    expect(result.organizationId).toBe('org_1');
    expect(result.planTier).toBe('starter');
    expect(result.status).toBe('active');
    // Both halves are kept, because cancelling later needs the email token and
    // this is the only event that carries it.
    expect(result.externalSubscriptionId).toBe('SUB_abc123::tok_xyz');
  });

  it('rejects a forged signature', async () => {
    await expect(provider.verifyWebhook(body, paystackSign(body, 'wrong-secret'))).rejects.toThrow();
  });

  it('rejects a tampered body under a valid old signature', async () => {
    const signature = paystackSign(body);
    const tampered = body.replace('"starter"', '"agency"');
    await expect(provider.verifyWebhook(tampered, signature)).rejects.toThrow();
  });

  it('rejects a missing signature', async () => {
    await expect(provider.verifyWebhook(body, null)).rejects.toThrow();
  });

  it('drops a subscriber to free when the subscription is disabled', async () => {
    const disabled = JSON.stringify({
      event: 'subscription.disable',
      data: { metadata: { organizationId: 'org_1', planTier: 'starter' } },
    });
    const result = await provider.verifyWebhook(disabled, paystackSign(disabled));
    expect(result.planTier).toBe('free');
    expect(result.status).toBe('canceled');
  });

  it('marks a failed invoice past_due without changing the plan', async () => {
    const failed = JSON.stringify({
      event: 'invoice.payment_failed',
      data: { metadata: { organizationId: 'org_1', planTier: 'professional' } },
    });
    const result = await provider.verifyWebhook(failed, paystackSign(failed));
    expect(result.status).toBe('past_due');
    expect(result.planTier).toBe('professional');
  });

  it('reads metadata that arrives as a JSON string', async () => {
    const stringified = JSON.stringify({
      event: 'charge.success',
      data: { metadata: JSON.stringify({ organizationId: 'org_2', planTier: 'agency' }) },
    });
    const result = await provider.verifyWebhook(stringified, paystackSign(stringified));
    expect(result.organizationId).toBe('org_2');
    expect(result.planTier).toBe('agency');
  });

  it('ignores an event with no organization rather than guessing one', async () => {
    const orphan = JSON.stringify({ event: 'charge.success', data: {} });
    const result = await provider.verifyWebhook(orphan, paystackSign(orphan));
    expect(result.handled).toBe(false);
  });
});

describe('paystack subscription reference packing', () => {
  it('round-trips a code and token', () => {
    const packed = packSubscriptionRef('SUB_1', 'tok_1');
    expect(unpackSubscriptionRef(packed)).toEqual({ code: 'SUB_1', token: 'tok_1' });
  });

  it('reads a bare code written before packing existed', () => {
    expect(unpackSubscriptionRef('SUB_legacy')).toEqual({ code: 'SUB_legacy' });
  });

  it('refuses to cancel without a token instead of calling the API blind', async () => {
    const provider = new PaystackBillingProvider(SECRET, 'NGN');
    await expect(provider.cancelSubscription('SUB_no_token')).rejects.toThrow(/email token/i);
  });
});

describe('flutterwave webhook verification', () => {
  const provider = new FlutterwaveBillingProvider(SECRET, HASH, 'NGN');

  const success = JSON.stringify({
    event: 'charge.completed',
    data: {
      status: 'successful',
      id: 9911,
      tx_ref: 'mp_org1_starter_abc',
      customer: { email: 'buyer@example.com' },
      meta: { organizationId: 'org_1', planTier: 'starter' },
    },
  });

  it('accepts the configured verif-hash', async () => {
    const result = await provider.verifyWebhook(success, HASH);
    expect(result.handled).toBe(true);
    expect(result.status).toBe('active');
  });

  /**
   * `data.id` on a charge event is the TRANSACTION id. Cancelling needs the
   * SUBSCRIPTION id, which only the subscriptions listing exposes — so storing
   * 9911 here would produce a subscription nobody can cancel.
   */
  it('stores the customer email, never the transaction id', async () => {
    const result = await provider.verifyWebhook(success, HASH);
    expect(result.externalSubscriptionId).toBe('email:buyer@example.com');
    expect(result.externalSubscriptionId).not.toBe('9911');
  });

  it('refuses to cancel a legacy transaction-id reference instead of failing opaquely', async () => {
    await expect(provider.cancelSubscription('9911')).rejects.toThrow(/dashboard/i);
  });

  it('rejects a wrong verif-hash', async () => {
    await expect(provider.verifyWebhook(success, 'not-the-hash-value!!')).rejects.toThrow();
  });

  /**
   * Flutterwave posts failures to the same endpoint with the same event name,
   * so trusting the event name alone would upgrade customers whose payment
   * just failed.
   */
  it('treats an unsuccessful charge as past_due, not active', async () => {
    const failed = JSON.stringify({
      event: 'charge.completed',
      data: { status: 'failed', meta: { organizationId: 'org_1', planTier: 'starter' } },
    });
    const result = await provider.verifyWebhook(failed, HASH);
    expect(result.status).toBe('past_due');
  });

  it('has no hosted portal and says so plainly', async () => {
    await expect(provider.createPortalSession()).rejects.toThrow(/portal/i);
  });
});

describe('plan lookup', () => {
  it('falls back to the free plan for an unknown tier', () => {
    // @ts-expect-error deliberately passing an invalid tier
    expect(planFor('enterprise').tier).toBe('free');
  });
});

/**
 * The redirect fallback's parsing half.
 *
 * These cover what each processor's verify endpoint actually returns, because
 * the two disagree on every detail that matters: Paystack reports kobo and a
 * string `status`, Flutterwave reports major units and the word 'successful',
 * and only one of them can yield a handle that cancels the subscription later.
 */
describe('verifyTransaction', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Answers every request with one body, in the envelope that adapter expects. */
  function stubFetch(body: unknown, ok = true): void {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status: ok ? 200 : 400,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
  }

  describe('flutterwave', () => {
    const provider = new FlutterwaveBillingProvider(SECRET, HASH, 'NGN');

    it('settles a successful charge and reads the plan from the processor', async () => {
      stubFetch({
        status: 'success',
        data: {
          status: 'successful',
          amount: 7_500,
          currency: 'NGN',
          customer: { email: 'buyer@example.com' },
          meta: { organizationId: 'org_1', planTier: 'starter' },
        },
      });

      const result = await provider.verifyTransaction('mp_org1_starter_abc');
      expect(result.settled).toBe(true);
      expect(result.organizationId).toBe('org_1');
      expect(result.planTier).toBe('starter');
      // V3 reports major units, so no division here.
      expect(result.amountPaid).toBe(7_500);
      expect(result.currency).toBe('NGN');
      // The cancellable handle IS derivable for Flutterwave: it is the email.
      expect(result.externalSubscriptionId).toBe('email:buyer@example.com');
    });

    it('refuses a charge that did not succeed', async () => {
      stubFetch({ status: 'success', data: { status: 'failed', meta: { organizationId: 'org_1' } } });
      const result = await provider.verifyTransaction('ref');
      expect(result.settled).toBe(false);
    });

    it('refuses a charge carrying no organization rather than guessing one', async () => {
      stubFetch({ status: 'success', data: { status: 'successful', amount: 7_500, meta: {} } });
      const result = await provider.verifyTransaction('ref');
      expect(result.settled).toBe(false);
      expect(result.organizationId).toBeUndefined();
    });
  });

  describe('paystack', () => {
    const provider = new PaystackBillingProvider(SECRET, 'NGN');

    it('converts kobo back to naira', async () => {
      stubFetch({
        status: true,
        data: {
          status: 'success',
          amount: 750_000,
          currency: 'NGN',
          metadata: { organizationId: 'org_1', planTier: 'starter' },
        },
      });

      const result = await provider.verifyTransaction('ref_1');
      expect(result.settled).toBe(true);
      // 750000 kobo is 7,500 naira. Reporting the kobo figure would look like
      // a hundredfold overpayment and pass every amount check by accident.
      expect(result.amountPaid).toBe(7_500);
    });

    it('reads metadata that arrives as a JSON string', async () => {
      stubFetch({
        status: true,
        data: {
          status: 'success',
          amount: 750_000,
          metadata: JSON.stringify({ organizationId: 'org_9', planTier: 'agency' }),
        },
      });

      const result = await provider.verifyTransaction('ref_2');
      expect(result.organizationId).toBe('org_9');
      expect(result.planTier).toBe('agency');
    });

    it('survives metadata that is not valid JSON', async () => {
      stubFetch({ status: true, data: { status: 'success', metadata: '{not json' } });
      const result = await provider.verifyTransaction('ref_3');
      expect(result.settled).toBe(false);
    });

    it('refuses an abandoned transaction', async () => {
      stubFetch({ status: true, data: { status: 'abandoned', metadata: { organizationId: 'org_1' } } });
      expect((await provider.verifyTransaction('ref_4')).settled).toBe(false);
    });

    /**
     * Deliberate omission, not an oversight: the email_token needed to cancel
     * arrives only in the subscription.create webhook, so a verification can
     * never produce a usable handle. Returning the bare code would overwrite a
     * stored, working one with something that cannot cancel anything.
     */
    it('never returns a subscription handle it cannot build', async () => {
      stubFetch({
        status: true,
        data: { status: 'success', amount: 750_000, metadata: { organizationId: 'org_1', planTier: 'starter' } },
      });
      const result = await provider.verifyTransaction('ref_5');
      expect(result.settled).toBe(true);
      expect(result.externalSubscriptionId).toBeUndefined();
    });
  });
});
