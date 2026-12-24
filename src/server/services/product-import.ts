import type { AuthContext } from '@/server/auth/context';
import { logger } from '@/lib/logger';
import { uploadMedia } from './media';
import { fetchGuarded } from './url-fetch';

/**
 * Builds a product draft from a public product page.
 *
 * The result is a DRAFT, deliberately. Everything the AI later writes — every
 * headline, price and claim across seven platforms — is derived from these
 * fields, so a wrong scrape becomes a wrong advert published to a real
 * audience. A person confirms the fields before anything is generated.
 *
 * Three sources are tried in order of how much the page is promising:
 *   1. JSON-LD `Product` — structured, explicitly published for machines
 *   2. OpenGraph — written for social previews, so usually accurate
 *   3. plain <title> and <meta name="description"> — last resort
 *
 * Nothing here is a parser in the strict sense. A product page is not reliably
 * well-formed, a dependency-free regex pass gets the handful of fields we want
 * from the overwhelming majority of pages, and a miss costs the customer a bit
 * of typing rather than a broken import.
 */

/**
 * Makes a scraped price fit a numeric form field.
 *
 * A page may publish "12,000", "₦4,500.00" or "USD 24.99" where the form
 * accepts digits and at most one decimal point. Handing the raw string to the
 * input shows the customer a validation error on a field they never typed in,
 * so the cleaning happens here, next to the parsing that produced it.
 */
export function normalisePriceForInput(raw: string | null | undefined): string {
  if (!raw) return '';

  const cleaned = raw.replace(/[^\d.,]/g, '');
  if (!cleaned) return '';

  const dots = (cleaned.match(/\./g) ?? []).length;
  const commas = (cleaned.match(/,/g) ?? []).length;

  // With both separators present the LAST one is the decimal point and the
  // other groups thousands. That one rule reads "4,500.00" and "1.299,00"
  // correctly, which matters because they are the same price written two ways
  // and guessing wrong prices a product at a hundredth of its value.
  if (dots > 0 && commas > 0) {
    const decimal = cleaned.lastIndexOf('.') > cleaned.lastIndexOf(',') ? '.' : ',';
    const at = cleaned.lastIndexOf(decimal);
    const whole = cleaned.slice(0, at).replace(/[.,]/g, '');
    const fraction = cleaned.slice(at + 1).replace(/[.,]/g, '').slice(0, 2);
    if (!whole) return '';
    return fraction ? `${whole}.${fraction}` : whole;
  }

  const only = dots > 0 ? '.' : commas > 0 ? ',' : '';
  if (!only) return cleaned;

  const parts = cleaned.split(only);
  const tail = parts[parts.length - 1] ?? '';

  // Several separators can only be grouping: 1.299.500 is one and a bit
  // million, never a decimal.
  if (parts.length > 2) return parts.join('');

  const head = parts[0] ?? '';
  if (!head) return '';

  // Three digits after the separator is grouping, whichever separator it is:
  // "12,000" is twelve thousand and "1.299" is European for 1299. Either could
  // in principle be a decimal, but product prices are not quoted to three
  // decimal places -- and reading NGN 12,000 as twelve naira would be by far
  // the worse mistake in the market this sells into.
  if (tail.length === 3) return parts.join('');

  return tail ? `${head}.${tail.slice(0, 2)}` : head;
}

/** The fields a page yields, before any image is fetched or stored. */
export type ParsedProduct = {
  name: string | null;
  description: string | null;
  price: string | null;
  currency: string | null;
  category: string | null;
  imageUrl: string | null;
  /** True when the page published JSON-LD rather than only social tags. */
  structured: boolean;
};

export type ImportedProduct = {
  name: string | null;
  description: string | null;
  price: string | null;
  currency: string | null;
  category: string | null;
  /** Stored media asset id, when an image was found and could be fetched. */
  mediaAssetId: string | null;
  /** The address actually imported, after redirects. */
  sourceUrl: string;
  /** What could not be found, so the form can point at what needs typing. */
  missing: string[];
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/* ------------------------------- helpers -------------------------------- */

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code: string) => {
    const key = code.toLowerCase();
    if (ENTITIES[key]) return ENTITIES[key];
    if (key.startsWith('#x')) {
      const n = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    if (key.startsWith('#')) {
      const n = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return match;
  });
}

function clean(value: unknown, max = 2000): string | null {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return null;
  const text = decodeEntities(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

/** Reads `<meta property="og:x" content="y">` whichever order the attributes sit in. */
function meta(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return clean(match[1]);
  }
  return null;
}

/** Walks JSON-LD, which may be a node, an array, or wrapped in an @graph. */
function findProductNode(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 6 || value === null || typeof value !== 'object') return null;

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findProductNode(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  const node = value as Record<string, unknown>;
  const type = node['@type'];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((t) => typeof t === 'string' && t.toLowerCase() === 'product')) {
    return node;
  }
  for (const key of ['@graph', 'mainEntity', 'itemListElement']) {
    const found = findProductNode(node[key], depth + 1);
    if (found) return found;
  }
  return null;
}

function jsonLdProduct(html: string): Record<string, unknown> | null {
  const blocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of blocks) {
    const raw = block[1];
    if (!raw) continue;
    try {
      const found = findProductNode(JSON.parse(raw));
      if (found) return found;
    } catch {
      // A single malformed block should not abandon the others.
    }
  }
  return null;
}

function firstOffer(node: Record<string, unknown>): Record<string, unknown> | null {
  const offers = node['offers'];
  if (Array.isArray(offers)) return (offers[0] as Record<string, unknown>) ?? null;
  if (offers && typeof offers === 'object') return offers as Record<string, unknown>;
  return null;
}

function imageFrom(node: Record<string, unknown> | null, html: string): string | null {
  const candidate = node?.['image'];
  if (typeof candidate === 'string') return candidate;
  if (Array.isArray(candidate) && typeof candidate[0] === 'string') return candidate[0];
  if (candidate && typeof candidate === 'object') {
    const url = (candidate as Record<string, unknown>)['url'];
    if (typeof url === 'string') return url;
  }
  return meta(html, 'og:image') ?? meta(html, 'twitter:image');
}

/* --------------------------------- main --------------------------------- */

/**
 * Pulls the fields out of a product page. Pure: no network, no database, so
 * the awkward real-world shapes can be covered by fixtures in tests.
 */
export function parseProductHtml(html: string): ParsedProduct {
  const node = jsonLdProduct(html);
  const offer = node ? firstOffer(node) : null;

  return {
    name:
      clean(node?.['name'], 200) ??
      meta(html, 'og:title') ??
      clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1], 200),
    description:
      clean(node?.['description']) ??
      meta(html, 'og:description') ??
      meta(html, 'description'),
    price:
      clean(offer?.['price'], 32) ??
      meta(html, 'product:price:amount') ??
      meta(html, 'og:price:amount'),
    currency:
      clean(offer?.['priceCurrency'], 8) ??
      meta(html, 'product:price:currency') ??
      meta(html, 'og:price:currency'),
    category: clean(node?.['category'], 80) ?? meta(html, 'product:category'),
    imageUrl: imageFrom(node, html),
    structured: Boolean(node),
  };
}

export async function importProductFromUrl(
  ctx: AuthContext,
  url: string,
  options: { brandId?: string | null } = {},
): Promise<ImportedProduct> {
  const page = await fetchGuarded(url, { accept: 'text/html,application/xhtml+xml' });
  const { name, description, price, currency, category, imageUrl, structured } =
    parseProductHtml(page.body.toString('utf8'));

  // The image is fetched through the same guard: an <img src> is just another
  // address a stranger chose, and redirecting it at a private host would be the
  // obvious way round a check applied only to the page itself.
  let mediaAssetId: string | null = null;
  if (imageUrl) {
    try {
      const absolute = new URL(imageUrl, page.finalUrl).toString();
      const image = await fetchGuarded(absolute, {
        accept: 'image/*',
        maxBytes: MAX_IMAGE_BYTES,
      });
      // uploadMedia re-checks the bytes against their magic numbers, so a page
      // serving HTML as its og:image is rejected there rather than stored.
      const asset = await uploadMedia(
        ctx,
        {
          buffer: image.body,
          filename: absolute.split('/').pop()?.slice(0, 120) ?? 'imported-image',
          brandId: options.brandId ?? null,
          altText: name,
        },
        'upload',
      );
      mediaAssetId = asset.id;
    } catch (error) {
      // A missing picture is worth far less than the text, and plenty of sites
      // hotlink-protect their images. Import the rest rather than fail.
      logger.warn('product_import.image_failed', {
        url: page.finalUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const missing: string[] = [];
  if (!name) missing.push('name');
  if (!description) missing.push('description');
  if (!price) missing.push('price');
  if (!mediaAssetId) missing.push('image');

  logger.info('product_import.completed', {
    url: page.finalUrl,
    structured,
    missing,
  });

  return {
    name,
    description,
    price,
    currency,
    category,
    mediaAssetId,
    sourceUrl: page.finalUrl,
    missing,
  };
}
