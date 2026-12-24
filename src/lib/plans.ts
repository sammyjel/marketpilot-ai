export type PlanTier = 'free' | 'starter' | 'professional' | 'agency';

/**
 * Currencies this installation can bill in.
 *
 * Naira is a first-class price, not a conversion of the dollar price. A
 * Nigerian SME comparing this product against Canva Pro at ₦5,500/month will
 * not accept $29 (several times that) however the exchange rate moves, and a
 * price that floats with the rate makes the product feel unsafe to commit to.
 * So each tier carries a price per currency, set deliberately for that market.
 */
export type BillingCurrency = 'USD' | 'NGN';

export type UsageMetric =
  | 'ai_generation'
  | 'image_generation'
  | 'video_generation'
  | 'voice_generation'
  | 'published_post'
  | 'connected_account'
  | 'storage_bytes';

/** `null` means unlimited for that metric on that plan. */
export type PlanLimits = Record<UsageMetric, number | null> & {
  brands: number | null;
  teamMembers: number | null;
};

export type Plan = {
  tier: PlanTier;
  name: string;
  description: string;
  /** Monthly price in MAJOR units (dollars, naira) per currency. */
  prices: Record<BillingCurrency, number>;
  highlighted?: boolean;
  highlights: string[];
  limits: PlanLimits;
};

const GB = 1024 * 1024 * 1024;

export const PLANS: Plan[] = [
  {
    tier: 'free',
    name: 'Free',
    description: 'Try the full pipeline on a couple of products.',
    prices: { USD: 0, NGN: 0 },
    highlights: ['3 campaigns per month', '1 brand', '2 connected accounts', 'All 7 platforms', 'Manual publish fallback'],
    limits: {
      ai_generation: 20,
      image_generation: 10,
      video_generation: 0,
      voice_generation: 0,
      published_post: 15,
      connected_account: 2,
      storage_bytes: 2 * GB,
      brands: 1,
      teamMembers: 1,
    },
  },
  {
    tier: 'starter',
    name: 'Starter',
    description: 'For a single business publishing every week.',
    // ₦7,500 sits just above Canva Pro's Nigerian price (₦5,500/month as of
    // early 2026) — close enough to compare against a tool the buyer already
    // knows, with the extra justified by publishing rather than just design.
    prices: { USD: 29, NGN: 7_500 },
    highlights: ['100 AI generations', '50 AI images', '3 brands', '6 connected accounts', 'Scheduling calendar'],
    limits: {
      ai_generation: 100,
      image_generation: 50,
      video_generation: 3,
      voice_generation: 10,
      published_post: 150,
      connected_account: 6,
      storage_bytes: 20 * GB,
      brands: 3,
      teamMembers: 3,
    },
  },
  {
    tier: 'professional',
    name: 'Professional',
    description: 'Video generation and higher volume for growing teams.',
    prices: { USD: 79, NGN: 20_000 },
    highlighted: true,
    highlights: ['400 AI generations', '200 AI images', '25 AI videos', '10 brands', 'AI performance insights'],
    limits: {
      ai_generation: 400,
      image_generation: 200,
      video_generation: 25,
      voice_generation: 100,
      published_post: 600,
      connected_account: 20,
      storage_bytes: 100 * GB,
      brands: 10,
      teamMembers: 10,
    },
  },
  {
    tier: 'agency',
    name: 'Agency',
    description: 'Multiple clients, bigger allowances, full team roles.',
    prices: { USD: 199, NGN: 50_000 },
    highlights: ['1,500 AI generations', '800 AI images', '100 AI videos', 'Unlimited brands', 'Client separation'],
    limits: {
      ai_generation: 1500,
      image_generation: 800,
      video_generation: 100,
      voice_generation: 500,
      published_post: null,
      connected_account: null,
      storage_bytes: 500 * GB,
      brands: null,
      teamMembers: 25,
    },
  },
];

const BY_TIER = new Map(PLANS.map((plan) => [plan.tier, plan]));

export function planFor(tier: PlanTier): Plan {
  return BY_TIER.get(tier) ?? PLANS[0]!;
}

export function limitFor(tier: PlanTier, metric: UsageMetric): number | null {
  return planFor(tier).limits[metric];
}

/** Monthly price for a tier in the given currency, in major units. */
export function priceFor(tier: PlanTier, currency: BillingCurrency): number {
  return planFor(tier).prices[currency];
}

/**
 * The smallest unit a processor expects for a currency.
 *
 * Paystack takes naira in kobo (×100). Flutterwave V3 takes major units for
 * the same currency. Getting this backwards either charges a customer a
 * hundred times too much or lets them pay a hundredth of the price, so the
 * conversion lives here rather than being inlined at each call site.
 */
export const CURRENCY_SUBUNITS: Record<BillingCurrency, number> = {
  USD: 100,
  NGN: 100,
};

export function toSubunits(amountMajor: number, currency: BillingCurrency): number {
  return Math.round(amountMajor * CURRENCY_SUBUNITS[currency]);
}

const CURRENCY_SYMBOLS: Record<BillingCurrency, string> = {
  USD: '$',
  NGN: '₦',
};

/**
 * Display form of a price. Thousands separators matter here: naira prices run
 * to five figures, and "₦20000" reads as noise where "₦20,000" reads as money.
 */
export function formatPrice(amountMajor: number, currency: BillingCurrency): string {
  if (amountMajor === 0) return 'Free';
  const digits = Number.isInteger(amountMajor) ? 0 : 2;
  return `${CURRENCY_SYMBOLS[currency]}${amountMajor.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export const USAGE_METRIC_LABELS: Record<UsageMetric, string> = {
  ai_generation: 'AI generations',
  image_generation: 'Image generations',
  video_generation: 'Video generations',
  voice_generation: 'Voice-overs',
  published_post: 'Published posts',
  connected_account: 'Connected accounts',
  storage_bytes: 'Storage',
};
