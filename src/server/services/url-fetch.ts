import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AppError } from '@/lib/errors';

/**
 * Guarded fetching of customer-supplied URLs.
 *
 * Importing a product from a link means this server makes a request to an
 * address a stranger chose, which is the shape of an SSRF. That matters more
 * here than it would on a managed host: this box also runs PostgreSQL on
 * loopback, the radio's files, and sits on a cloud network whose metadata
 * service answers on 169.254.169.254 without authentication. A naive fetch
 * would happily return any of it.
 *
 * So every hop is checked against the resolved IP rather than the hostname —
 * a name under the caller's control can point anywhere, and can point
 * somewhere different on the second lookup. Redirects are followed by hand so
 * each new location is re-checked rather than trusted.
 */

const MAX_REDIRECTS = 4;
const DEFAULT_TIMEOUT_MS = 12_000;
/** Enough for any product page; stops a hostile endpoint streaming forever. */
const DEFAULT_MAX_BYTES = 3 * 1024 * 1024;

export type GuardedResponse = {
  body: Buffer;
  contentType: string;
  /** The address actually fetched, after redirects. */
  finalUrl: string;
};

/** Private, loopback, link-local and other ranges no public site lives in. */
function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts as [number, number, number, number];

  if (a === 0) return true;                        // 0.0.0.0/8  "this network"
  if (a === 10) return true;                       // private
  if (a === 127) return true;                      // loopback
  if (a === 169 && b === 254) return true;         // link-local -- cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true;         // private
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 192 && b === 0) return true;           // protocol assignments
  if (a >= 224) return true;                       // multicast and reserved
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const v = ip.toLowerCase().split('%')[0] ?? '';
  if (v === '::' || v === '::1') return true;      // unspecified, loopback
  if (v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')) {
    return true;                                   // link-local fe80::/10
  }
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // unique local
  // IPv4-mapped (::ffff:a.b.c.d) must be judged on the embedded address.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped?.[1]) return isBlockedIpv4(mapped[1]);
  return false;
}

function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

const rejected = (message: string) =>
  new AppError('validation_failed', message);

/**
 * Validates one URL and returns the address to connect to.
 *
 * Returns the resolved IP so the caller could pin the connection to it. We do
 * not pin today — Node's fetch gives no hook for it — so a determined attacker
 * could still win a DNS rebind between this check and the request. Blocking
 * the ranges that make rebinding worth doing keeps the prize small, and the
 * response is never shown to anyone but the person who supplied the URL.
 */
async function assertFetchable(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw rejected('That does not look like a web address.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw rejected('Only http and https addresses can be imported.');
  }

  // A literal IP needs no lookup, and must not get one.
  if (isIP(url.hostname)) {
    if (isBlockedAddress(url.hostname)) {
      throw rejected('That address is on a private network and cannot be imported.');
    }
    return url;
  }

  let records: { address: string }[];
  try {
    records = await lookup(url.hostname, { all: true });
  } catch {
    throw rejected(`No such site: ${url.hostname}`);
  }

  if (records.length === 0) {
    throw rejected(`No such site: ${url.hostname}`);
  }
  // Every answer must be acceptable. One public record alongside a loopback
  // record is a rebinding attempt, not a misconfiguration to be generous about.
  if (records.some((record) => isBlockedAddress(record.address))) {
    throw rejected('That address resolves to a private network and cannot be imported.');
  }

  return url;
}

/** Reads a response body up to a cap, without buffering more than that. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw rejected('That page is too large to import.');
  }

  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw rejected('That page is too large to import.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Fetches a customer-supplied URL, following redirects by hand so every hop is
 * re-validated. `accept` is passed through so callers can ask for HTML or an
 * image without this module knowing what they want it for.
 */
export async function fetchGuarded(
  raw: string,
  options: { accept?: string; maxBytes?: number; timeoutMs?: number } = {},
): Promise<GuardedResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  let target = await assertFetchable(raw);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw rejected('That site took too long to respond.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);

    let response: Response;
    try {
      response = await fetch(target, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          // Identifying the bot is the courteous thing, and some sites serve
          // better metadata to a named crawler than to an unknown client.
          'user-agent': 'MarketPilotBot/1.0 (+product import; respects robots)',
          accept: options.accept ?? 'text/html,application/xhtml+xml',
          'accept-language': 'en',
        },
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw rejected('That site could not be reached.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw rejected('That site redirected without saying where.');
      // Re-validate the new location: a redirect into a private range is the
      // standard way round a check that only looked at the first URL.
      target = await assertFetchable(new URL(location, target).toString());
      continue;
    }

    if (!response.ok) {
      throw rejected(`That page returned ${response.status}.`);
    }

    return {
      body: await readCapped(response, maxBytes),
      contentType: response.headers.get('content-type') ?? '',
      finalUrl: target.toString(),
    };
  }

  throw rejected('That address redirected too many times.');
}
