import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, like } from 'drizzle-orm';
import type * as BillingProviders from '@/providers/billing';

/**
 * The redirect fallback's decision half, against a real database.
 *
 * This is the money path: `confirmCheckout` runs on a page the customer can
 * reload at will, with any query string they care to type, and it grants paid
 * plans. The parsing is covered by unit tests; what is covered here is whether
 * the guards actually refuse — because every one of them is the difference
 * between a paid upgrade and a free one.
 *
 * The provider is stubbed rather than the network, so each test states exactly
 * what the processor claims and asserts what the app does with it.
 */
const stub = vi.hoisted(() => ({
  verification: {} as Record<string, unknown>,
  /** Set to simulate the processor being unreachable. */
  unreachable: false,
}));

vi.mock('@/providers/billing', async (importOriginal) => {
  const actual = await importOriginal<typeof BillingProviders>();
  return {
    ...actual,
    isMockBilling: () => false,
    billing: () => ({
      name: 'flutterwave',
      isConfigured: () => true,
      createCheckout: async () => ({ url: null, externalId: null, appliedImmediately: false }),
      createPortalSession: async () => ({ url: '' }),
      cancelSubscription: async () => undefined,
      verifyWebhook: async () => ({ handled: false }),
      verifyTransaction: async () => {
        if (stub.unreachable) throw new Error('connect ETIMEDOUT');
        return stub.verification;
      },
    }),
  };
});

const { closeDb, getDb } = await import('@/server/db');
const { notifications, organizations } = await import('@/server/db/schema');
const { confirmCheckout, getSubscription } = await import('@/server/services/billing');
const { createTestContext } = await import('../helpers/fixtures');

afterAll(async () => {
  await closeDb();
});

/** The dollar price of the starter plan, which the test environment bills in. */
const STARTER_USD = 29;

describe('confirmCheckout', () => {
  beforeEach(() => {
    stub.verification = {};
    stub.unreachable = false;
  });

  it('upgrades the organization when the processor confirms payment', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = {
      settled: true,
      organizationId: ctx.organization.id,
      planTier: 'starter',
      amountPaid: STARTER_USD,
      currency: 'USD',
      externalSubscriptionId: 'email:buyer@example.com',
    };

    expect(await confirmCheckout(ctx.organization.id, 'ref_ok')).toBe(true);

    const subscription = await getSubscription(ctx);
    expect(subscription.planTier).toBe('starter');
    expect(subscription.status).toBe('active');
    expect(subscription.externalSubscriptionId).toBe('email:buyer@example.com');

    // The tier is mirrored onto the organization so limit checks need no join.
    const db = await getDb();
    const [org] = await db
      .select({ planTier: organizations.planTier })
      .from(organizations)
      .where(eq(organizations.id, ctx.organization.id))
      .limit(1);
    expect(org?.planTier).toBe('starter');
  });

  /**
   * The attack this stops: paste someone else's reference into your own
   * /billing URL. Without the check, their payment upgrades your workspace.
   */
  it('refuses a transaction that belongs to another organization', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = {
      settled: true,
      organizationId: 'org_belonging_to_someone_else',
      planTier: 'agency',
      amountPaid: 199,
      currency: 'USD',
    };

    expect(await confirmCheckout(ctx.organization.id, 'ref_theirs')).toBe(false);
    expect((await getSubscription(ctx)).planTier).toBe('free');
  });

  /**
   * The attack this stops: pay for starter, have the processor's record say
   * agency. The amount is the only thing that cannot be faked by metadata.
   */
  it('refuses a payment that does not cover the plan', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = {
      settled: true,
      organizationId: ctx.organization.id,
      planTier: 'agency',
      amountPaid: STARTER_USD,
      currency: 'USD',
    };

    expect(await confirmCheckout(ctx.organization.id, 'ref_short')).toBe(false);
    expect((await getSubscription(ctx)).planTier).toBe('free');
  });

  it('refuses a payment made in a different currency', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = {
      settled: true,
      organizationId: ctx.organization.id,
      planTier: 'starter',
      // 7,500 of anything clears a $29 threshold numerically; only the currency
      // check catches that this is naira against a dollar price.
      amountPaid: 7_500,
      currency: 'NGN',
    };

    expect(await confirmCheckout(ctx.organization.id, 'ref_wrong_currency')).toBe(false);
    expect((await getSubscription(ctx)).planTier).toBe('free');
  });

  it('reports nothing confirmed when the processor says the charge failed', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = { settled: false, reason: 'transaction status failed' };

    expect(await confirmCheckout(ctx.organization.id, 'ref_failed')).toBe(false);
    expect((await getSubscription(ctx)).planTier).toBe('free');
  });

  it('does not throw when the processor cannot be reached', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    // A provider outage must not break the billing page. The webhook is still
    // free to confirm the same payment afterwards.
    stub.unreachable = true;

    await expect(confirmCheckout(ctx.organization.id, 'ref_down')).resolves.toBe(false);
    expect((await getSubscription(ctx)).planTier).toBe('free');
  });

  /**
   * Both channels confirm the same payment and either may win the race. The
   * write is harmless to repeat; telling the customer twice is not.
   */
  it('tells the customer once when both channels confirm the same payment', async () => {
    const ctx = await createTestContext({ planTier: 'free' });
    stub.verification = {
      settled: true,
      organizationId: ctx.organization.id,
      planTier: 'professional',
      amountPaid: 79,
      currency: 'USD',
      externalSubscriptionId: 'email:twice@example.com',
    };

    expect(await confirmCheckout(ctx.organization.id, 'ref_race')).toBe(true);
    expect(await confirmCheckout(ctx.organization.id, 'ref_race')).toBe(true);

    const db = await getDb();
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.organizationId, ctx.organization.id),
          like(notifications.title, 'Plan updated%'),
        ),
      );

    expect(rows).toHaveLength(1);
    expect((await getSubscription(ctx)).planTier).toBe('professional');
  });
});
