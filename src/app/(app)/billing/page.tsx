import type { Metadata } from 'next';
import { CheckCircle2 } from 'lucide-react';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Alert, Badge, PageHeader } from '@/components/ui/primitives';
import { PlanPicker } from '@/components/billing/plan-picker';
import { UsageMeters } from '@/components/billing/usage-meters';
import { env } from '@/lib/env';
import { PLANS, formatPrice, planFor } from '@/lib/plans';
import { isMockBilling } from '@/providers/billing';
import { requireCapability } from '@/server/auth/context';
import { confirmCheckout, getSubscription } from '@/server/services/billing';
import { getUsageSummary } from '@/server/services/usage';

export const metadata: Metadata = { title: 'Billing' };

/**
 * Each processor names the reference it appends to the return URL differently,
 * and some append more than one. Any of these is the handle for the
 * transaction the customer has just completed.
 */
type CheckoutReturn = {
  changed?: string;
  /** Paystack */
  reference?: string;
  trxref?: string;
  /** Flutterwave */
  tx_ref?: string;
  /** Stripe */
  session_id?: string;
};

export default async function BillingPage({ searchParams }: { searchParams: Promise<CheckoutReturn> }) {
  const ctx = await requireCapability('billing:manage');
  const params = await searchParams;

  // Confirming on return is a write during a GET, which is deliberate: it is
  // how every one of these processors expects a return URL to behave, and it
  // is the only moment we know a customer has finished paying. It is safe to
  // repeat -- the verification is authoritative and applying is idempotent --
  // so a reload or a back button costs nothing.
  const reference = params.reference ?? params.trxref ?? params.tx_ref ?? params.session_id;
  const confirmed = reference ? await confirmCheckout(ctx.organization.id, reference) : false;

  const [subscription, usage] = await Promise.all([getSubscription(ctx), getUsageSummary(ctx)]);
  const plan = planFor(subscription.planTier);
  const currency = env().BILLING_CURRENCY;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing & usage"
        description="Your plan sets the monthly allowances. Expensive generations are refused before they run, never billed by surprise."
      />

      {confirmed || params.changed ? <Alert tone="success">Your plan has been updated.</Alert> : null}

      {/*
        The customer came back from a payment page and we could not confirm it.
        Saying nothing here is the worst option available: they would believe
        the payment failed and pay again. The webhook may still arrive, so the
        honest message is that it is pending, not that it failed.
      */}
      {reference && !confirmed ? (
        <Alert tone="warning" title="We are still confirming your payment">
          If money has left your account, your plan will update within a few minutes — you do not need to pay again.
          Refresh this page, and contact us if it has not changed within the hour.
        </Alert>
      ) : null}

      {isMockBilling() ? (
        <Alert tone="warning" title="No payment provider configured">
          Plan changes apply immediately here and no money moves. Set <code>BILLING_PROVIDER</code> to{' '}
          <code>paystack</code>, <code>flutterwave</code> or <code>stripe</code>, along with{' '}
          <code>BILLING_SECRET</code>, to take real payments.
        </Alert>
      ) : null}

      <Card>
        <CardHeader
          title="Current plan"
          action={<Badge tone="brand">{plan.name}</Badge>}
          description={`Renews ${subscription.currentPeriodEnd.toISOString().slice(0, 10)}${
            subscription.cancelAtPeriodEnd ? ' — cancels at the end of this period' : ''
          }`}
        />
        <CardBody>
          <ul className="grid gap-2 sm:grid-cols-2">
            {plan.highlights.map((highlight) => (
              <li key={highlight} className="flex items-center gap-2 text-sm text-ink-700">
                <CheckCircle2 className="size-4 shrink-0 text-brand-600" aria-hidden="true" />
                {highlight}
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="This month" description="Resets on the first of each month, UTC." />
        <CardBody>
          <UsageMeters usage={usage} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Change plan" />
        <CardBody>
          <PlanPicker
            plans={PLANS.map((entry) => ({
              tier: entry.tier,
              name: entry.name,
              description: entry.description,
              priceLabel: formatPrice(entry.prices[currency], currency),
              isFree: entry.prices[currency] === 0,
              highlights: entry.highlights,
              highlighted: entry.highlighted ?? false,
            }))}
            currentTier={subscription.planTier}
            mock={isMockBilling()}
            canCancel={subscription.planTier !== 'free' && !subscription.cancelAtPeriodEnd}
          />
        </CardBody>
      </Card>
    </div>
  );
}
