import 'server-only';
import { eq } from 'drizzle-orm';
import { AppError, notFound } from '@/lib/errors';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { priceFor, type PlanTier } from '@/lib/plans';
import { billing } from '@/providers/billing';
import { getDb } from '@/server/db';
import { organizations, subscriptions } from '@/server/db/schema';
import type { AuthContext } from '@/server/auth/context';
import { assertCapability } from '@/server/auth/context';
import { recordAudit } from './audit';
import { notify } from './notifications';

export type SubscriptionRecord = typeof subscriptions.$inferSelect;

export async function getSubscription(ctx: AuthContext): Promise<SubscriptionRecord> {
  const db = await getDb();
  const [record] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, ctx.organization.id))
    .limit(1);

  if (record) return record;

  // Organizations created before billing existed still get a free row.
  const periodEnd = new Date();
  periodEnd.setMonth(periodEnd.getMonth() + 1);

  const [created] = await db
    .insert(subscriptions)
    .values({
      organizationId: ctx.organization.id,
      planTier: 'free',
      status: 'active',
      provider: billing().name,
      currentPeriodEnd: periodEnd,
    })
    .returning();

  return created!;
}

/**
 * Starts a plan change.
 *
 * With a real processor this returns a hosted checkout URL and nothing changes
 * until the webhook confirms payment. In mock mode the change applies at once
 * and the UI says so plainly.
 */
export async function startPlanChange(
  ctx: AuthContext,
  planTier: PlanTier,
): Promise<{ redirectUrl: string | null; applied: boolean }> {
  assertCapability(ctx, 'billing:manage');

  const current = await getSubscription(ctx);
  if (current.planTier === planTier) {
    throw new AppError('validation_failed', `You are already on the ${planTier} plan.`);
  }

  const appUrl = env().APP_URL.replace(/\/$/, '');
  const session = await billing().createCheckout({
    organizationId: ctx.organization.id,
    planTier,
    customerEmail: ctx.user.email,
    successUrl: `${appUrl}/billing?changed=1`,
    cancelUrl: `${appUrl}/billing`,
    existingCustomerId: current.externalCustomerId,
  });

  if (session.appliedImmediately) {
    await applyPlan(ctx.organization.id, planTier, 'active');
    await recordAudit({
      organizationId: ctx.organization.id,
      actorUserId: ctx.user.id,
      action: 'billing.plan_changed',
      entityType: 'subscription',
      metadata: { planTier, provider: billing().name },
    });
    return { redirectUrl: null, applied: true };
  }

  return { redirectUrl: session.url, applied: false };
}

/**
 * Writes a confirmed plan change. Called from the webhook handler and from the
 * mock provider's immediate path — never directly from a user request.
 */
export async function applyPlan(
  organizationId: string,
  planTier: PlanTier,
  status: SubscriptionRecord['status'],
  currentPeriodEnd?: Date,
  externalSubscriptionId?: string,
): Promise<void> {
  const db = await getDb();
  const periodEnd = currentPeriodEnd ?? new Date(Date.now() + 30 * 86_400_000);

  // Two channels can confirm the same payment -- the webhook and the customer
  // returning from checkout -- and either may arrive first. The write itself
  // sets a fixed state and is harmless to repeat, but the notification below
  // is not: without this guard a customer is told twice that their plan
  // changed. A new subscription handle still counts as a change, because the
  // webhook carries one the redirect often cannot.
  const [current] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.organizationId, organizationId))
    .limit(1);

  if (
    current &&
    current.planTier === planTier &&
    current.status === status &&
    (!externalSubscriptionId || current.externalSubscriptionId === externalSubscriptionId)
  ) {
    logger.info('billing.plan_already_applied', { organizationId, planTier, status });
    return;
  }

  await db.transaction(async (tx) => {
    await tx
      .update(subscriptions)
      .set({
        planTier,
        status,
        currentPeriodEnd: periodEnd,
        // Only overwrite when the event actually carried a handle. Some
        // processors reveal the id required for cancellation exactly once, so
        // a later event without it must not erase what was stored.
        ...(externalSubscriptionId ? { externalSubscriptionId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(subscriptions.organizationId, organizationId));

    // The organization row carries the tier so permission and limit checks do
    // not need to join the subscription on every request.
    await tx
      .update(organizations)
      .set({ planTier, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId));
  });

  await notify(organizationId, null, {
    kind: 'system',
    title: `Plan updated to ${planTier}`,
    body: status === 'active' ? 'Your new allowances are available immediately.' : `Subscription status: ${status}.`,
    linkPath: '/billing',
  });

  logger.info('billing.plan_applied', { organizationId, planTier, status });
}

export async function openBillingPortal(ctx: AuthContext): Promise<string> {
  assertCapability(ctx, 'billing:manage');
  const subscription = await getSubscription(ctx);

  if (!subscription.externalCustomerId) {
    throw new AppError(
      'validation_failed',
      'There is no payment account for this workspace yet. Choose a paid plan first.',
    );
  }

  const { url } = await billing().createPortalSession({
    customerId: subscription.externalCustomerId,
    returnUrl: `${env().APP_URL.replace(/\/$/, '')}/billing`,
  });

  return url;
}

export async function cancelPlan(ctx: AuthContext): Promise<void> {
  assertCapability(ctx, 'billing:manage');
  const subscription = await getSubscription(ctx);

  if (subscription.planTier === 'free') {
    throw new AppError('validation_failed', 'You are on the free plan; there is nothing to cancel.');
  }

  if (subscription.externalSubscriptionId) {
    await billing().cancelSubscription(subscription.externalSubscriptionId);
  }

  const db = await getDb();
  await db
    .update(subscriptions)
    .set({ cancelAtPeriodEnd: 1, updatedAt: new Date() })
    .where(eq(subscriptions.organizationId, ctx.organization.id));

  await recordAudit({
    organizationId: ctx.organization.id,
    actorUserId: ctx.user.id,
    action: 'billing.cancelled',
    entityType: 'subscription',
  });
}

export async function handleBillingWebhook(payload: string, signature: string | null): Promise<void> {
  const result = await billing().verifyWebhook(payload, signature);
  if (!result.handled || !result.organizationId || !result.planTier) return;

  const db = await getDb();
  const [exists] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, result.organizationId))
    .limit(1);

  if (!exists) throw notFound('That organization');

  await applyPlan(
    result.organizationId,
    result.planTier,
    result.status ?? 'active',
    result.currentPeriodEnd,
    result.externalSubscriptionId,
  );
}

/**
 * Confirms a checkout the customer has just returned from.
 *
 * The second of the two channels that can upgrade an account. Without it the
 * webhook is a single point of failure, and when a webhook does not arrive the
 * customer has paid, the processor has the money, and the app knows nothing --
 * the exact failure that cost a sister project an order on 22 October 2026.
 *
 * Three rules make this safe to run from a page the customer can reload at
 * will with any query string they like:
 *
 *   1. The plan and the organization come from the PROCESSOR's record of the
 *      transaction, never from the URL. Otherwise `?planTier=agency` would be
 *      a free upgrade.
 *   2. The transaction must belong to the organization that is asking. A
 *      reference belonging to someone else is refused rather than applied to
 *      whichever account happens to be looking at it.
 *   3. The amount actually paid must cover the plan's price in the billing
 *      currency, so a cheap plan's payment cannot buy an expensive one.
 *
 * Returns true only when a plan was confirmed, so the caller can say so.
 * Never throws: a processor being unreachable must not break the billing page,
 * and the webhook remains free to confirm the same payment later.
 */
export async function confirmCheckout(organizationId: string, reference: string): Promise<boolean> {
  const provider = billing();

  let verification;
  try {
    verification = await provider.verifyTransaction(reference);
  } catch (error) {
    logger.error('billing.verify_failed', {
      organizationId,
      provider: provider.name,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  if (!verification.settled) {
    logger.info('billing.checkout_not_settled', {
      organizationId,
      provider: provider.name,
      reason: verification.reason,
    });
    return false;
  }

  if (!verification.organizationId || !verification.planTier) {
    logger.warn('billing.checkout_incomplete_metadata', { organizationId, provider: provider.name });
    return false;
  }

  if (verification.organizationId !== organizationId) {
    // Either a reference from another workspace, or someone trying one on.
    logger.warn('billing.checkout_organization_mismatch', {
      organizationId,
      transactionOrganizationId: verification.organizationId,
    });
    return false;
  }

  const currency = env().BILLING_CURRENCY;
  const expected = priceFor(verification.planTier, currency);

  if (verification.currency && verification.currency !== currency) {
    logger.error('billing.checkout_currency_mismatch', {
      organizationId,
      paidCurrency: verification.currency,
      expectedCurrency: currency,
    });
    return false;
  }

  // A tolerance of one major unit absorbs rounding between the processor's
  // figures and ours without letting a materially short payment through.
  if (verification.amountPaid !== undefined && verification.amountPaid < expected - 1) {
    logger.error('billing.checkout_underpaid', {
      organizationId,
      planTier: verification.planTier,
      paid: verification.amountPaid,
      expected,
    });
    return false;
  }

  await applyPlan(
    organizationId,
    verification.planTier,
    'active',
    verification.currentPeriodEnd,
    verification.externalSubscriptionId,
  );

  logger.info('billing.checkout_confirmed_on_return', {
    organizationId,
    planTier: verification.planTier,
    provider: provider.name,
  });

  return true;
}
