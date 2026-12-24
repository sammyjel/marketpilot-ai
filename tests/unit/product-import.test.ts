import { describe, expect, it } from 'vitest';
import { normalisePriceForInput, parseProductHtml } from '@/server/services/product-import';
import { fetchGuarded } from '@/server/services/url-fetch';

/**
 * The guard matters more than the parser. A bad parse costs the customer some
 * typing; a bad guard turns the server into a proxy for its own private
 * network — which on this host includes PostgreSQL on loopback and a cloud
 * metadata service that answers without credentials.
 *
 * Every address below is rejected before any socket is opened, so these tests
 * make no network calls.
 */
describe('fetchGuarded rejects addresses that are not the public internet', () => {
  const blocked: [string, string][] = [
    ['loopback', 'http://127.0.0.1/'],
    ['loopback by other octet', 'http://127.99.42.7/'],
    ['IPv6 loopback', 'http://[::1]/'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['private 10/8', 'http://10.0.0.5/'],
    ['private 172.16/12', 'http://172.16.0.1/'],
    ['private 172.31/12 upper bound', 'http://172.31.255.254/'],
    ['private 192.168/16', 'http://192.168.1.1/'],
    ['carrier-grade NAT', 'http://100.64.0.1/'],
    ['this-network 0/8', 'http://0.0.0.0/'],
    ['multicast', 'http://239.255.255.250/'],
    ['IPv4-mapped IPv6 loopback', 'http://[::ffff:127.0.0.1]/'],
    ['unique local IPv6', 'http://[fd00::1]/'],
    ['link-local IPv6', 'http://[fe80::1]/'],
  ];

  for (const [label, url] of blocked) {
    it(`refuses ${label}`, async () => {
      await expect(fetchGuarded(url)).rejects.toThrow(/private network|does not look like/i);
    });
  }

  it('refuses a non-http scheme', async () => {
    await expect(fetchGuarded('file:///etc/passwd')).rejects.toThrow(/http and https/i);
    await expect(fetchGuarded('gopher://example.com/')).rejects.toThrow(/http and https/i);
  });

  it('refuses something that is not a URL at all', async () => {
    await expect(fetchGuarded('not a url')).rejects.toThrow(/web address/i);
  });

  // 172.32 is outside the private 172.16/12 block and must NOT be caught by a
  // range check that is too eager -- the guard has to be exact, or it starts
  // refusing legitimate customer sites.
  it('does not treat 172.32 as private', async () => {
    await expect(fetchGuarded('http://172.32.0.1/')).rejects.not.toThrow(/private network/i);
  });
});

describe('parseProductHtml', () => {
  it('prefers JSON-LD over social tags', () => {
    const html = `
      <html><head>
        <meta property="og:title" content="Social title">
        <meta property="og:description" content="Social description">
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Product",
           "name":"Shea Butter Hair Cream","description":"For dry 4C hair.",
           "category":"Hair care","image":"https://cdn.example.com/a.jpg",
           "offers":{"@type":"Offer","price":"4500.00","priceCurrency":"NGN"}}
        </script>
      </head><body></body></html>`;

    const parsed = parseProductHtml(html);
    expect(parsed.name).toBe('Shea Butter Hair Cream');
    expect(parsed.description).toBe('For dry 4C hair.');
    expect(parsed.price).toBe('4500.00');
    expect(parsed.currency).toBe('NGN');
    expect(parsed.category).toBe('Hair care');
    expect(parsed.imageUrl).toBe('https://cdn.example.com/a.jpg');
    expect(parsed.structured).toBe(true);
  });

  it('falls back to OpenGraph when there is no JSON-LD', () => {
    const html = `
      <html><head>
        <meta property="og:title" content="Ankara Tote Bag">
        <meta property="og:description" content="Hand sewn in Lagos.">
        <meta property="og:image" content="/img/tote.png">
        <meta property="product:price:amount" content="12000">
        <meta property="product:price:currency" content="NGN">
      </head></html>`;

    const parsed = parseProductHtml(html);
    expect(parsed.name).toBe('Ankara Tote Bag');
    expect(parsed.price).toBe('12000');
    expect(parsed.currency).toBe('NGN');
    expect(parsed.imageUrl).toBe('/img/tote.png');
    expect(parsed.structured).toBe(false);
  });

  it('falls back to <title> when a page offers nothing else', () => {
    const parsed = parseProductHtml('<html><head><title>  Plain  Page  </title></head></html>');
    expect(parsed.name).toBe('Plain Page');
    expect(parsed.description).toBeNull();
    expect(parsed.price).toBeNull();
  });

  it('reads meta tags whichever order the attributes are in', () => {
    const html = `<meta content="Reversed order" property="og:title">`;
    expect(parseProductHtml(html).name).toBe('Reversed order');
  });

  it('decodes entities rather than publishing them raw', () => {
    const html = `<meta property="og:title" content="Mum &amp; Baby &#39;Soft&#39; Wrap">`;
    expect(parseProductHtml(html).name).toBe("Mum & Baby 'Soft' Wrap");
  });

  it('finds a Product nested in an @graph', () => {
    const html = `
      <script type="application/ld+json">
        {"@context":"https://schema.org","@graph":[
          {"@type":"WebSite","name":"The shop"},
          {"@type":"Product","name":"Nested product","offers":{"price":"10","priceCurrency":"USD"}}
        ]}
      </script>`;
    const parsed = parseProductHtml(html);
    expect(parsed.name).toBe('Nested product');
    expect(parsed.price).toBe('10');
  });

  it('survives one malformed JSON-LD block and reads the next', () => {
    const html = `
      <script type="application/ld+json">{ this is not json }</script>
      <script type="application/ld+json">{"@type":"Product","name":"Second block"}</script>`;
    expect(parseProductHtml(html).name).toBe('Second block');
  });

  it('takes the first image when JSON-LD gives an array', () => {
    const html = `
      <script type="application/ld+json">
        {"@type":"Product","name":"x","image":["https://a.test/1.jpg","https://a.test/2.jpg"]}
      </script>`;
    expect(parseProductHtml(html).imageUrl).toBe('https://a.test/1.jpg');
  });

  it('returns nulls rather than throwing on an empty page', () => {
    const parsed = parseProductHtml('');
    expect(parsed.name).toBeNull();
    expect(parsed.imageUrl).toBeNull();
    expect(parsed.structured).toBe(false);
  });
});

/**
 * The form accepts digits and at most one decimal point. A scraped price that
 * does not match shows the customer a validation error on a field they never
 * typed in, which is a worse first impression than an empty box.
 */
describe('normalisePriceForInput', () => {
  it('keeps a plain price unchanged', () => {
    expect(normalisePriceForInput('24.99')).toBe('24.99');
    expect(normalisePriceForInput('7500')).toBe('7500');
  });

  it('strips currency symbols and words', () => {
    expect(normalisePriceForInput('USD 24.99')).toBe('24.99');
    expect(normalisePriceForInput('\u20a67500')).toBe('7500');
  });

  /**
   * The two conventions for the same price. Reading one as the other prices a
   * product at a hundredth of its value, which is the single most damaging
   * thing this function could do -- the figure goes into a real advert.
   */
  it('reads both thousands conventions correctly', () => {
    expect(normalisePriceForInput('\u20a64,500.00')).toBe('4500.00');
    expect(normalisePriceForInput('1.299,00')).toBe('1299.00');
    expect(normalisePriceForInput('1,299.50')).toBe('1299.50');
  });

  it('treats repeated separators as grouping', () => {
    expect(normalisePriceForInput('1.299.500')).toBe('1299500');
    expect(normalisePriceForInput('1,299,500')).toBe('1299500');
  });

  it('reads a single comma as a decimal comma', () => {
    expect(normalisePriceForInput('24,99')).toBe('24.99');
  });

  /**
   * A three-digit tail is grouping, not a decimal, whichever separator carries
   * it. Reading NGN 12,000 as twelve naira is the worst available outcome in
   * the market this sells into, and no product is priced to three decimals.
   */
  it('treats a three-digit tail as grouping', () => {
    expect(normalisePriceForInput('1.299')).toBe('1299');
    expect(normalisePriceForInput('12,000')).toBe('12000');
  });

  it('truncates to two decimal places', () => {
    expect(normalisePriceForInput('24.9999')).toBe('24.99');
  });

  it('returns empty for nothing usable', () => {
    expect(normalisePriceForInput(null)).toBe('');
    expect(normalisePriceForInput('')).toBe('');
    expect(normalisePriceForInput('Call for price')).toBe('');
    expect(normalisePriceForInput('.50')).toBe('');
  });
});
