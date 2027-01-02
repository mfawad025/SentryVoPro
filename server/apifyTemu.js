/**
 * Temu search for the admin Marketplace check, through the Apify actor
 * "Temu Scraper" by memo23 (https://apify.com/memo23/temu-scraper).
 *
 * It searches Temu for the brand name and returns each product with its
 * price, units sold, link and the seller's store link. Temu doesn't show
 * seller names in search, so SentryVo can't judge the seller: most brands
 * don't sell on Temu at all, so any listing that uses the brand name is
 * worth a look (marketplace.js, temuRows).
 *
 * Settings (Render → Environment), besides APIFY_TOKEN and
 * APIFY_MONTHLY_LIMIT_USD (shared, see apify.js):
 *   APIFY_TEMU_ACTOR   actor to use (default memo23~temu-scraper)
 *   APIFY_TEMU_LIMIT   products per check (default 20, max 100)
 *   APIFY_TEMU_PRICE   USD per product for the spend estimate (default 0.0015)
 *   APIFY_TEMU_START   USD start fee per run (default 0.005)
 *
 * Temu sometimes blocks a search; the tool then returns few or no
 * products, and the admin page offers a manual Temu search link.
 */
const { runActor, costLine } = require('./apify');

// Marketplace check country → Temu store (the tool calls the UK store "uk").
const MARKETS = {
  us: 'us', gb: 'uk', uk: 'uk', de: 'de', fr: 'fr', es: 'es', it: 'it', nl: 'nl', ca: 'ca', au: 'au', nz: 'nz',
  sg: 'sg', my: 'my', th: 'th', ph: 'ph', mx: 'mx', jp: 'jp', ie: 'ie', pl: 'pl', se: 'se', ae: 'ae',
};

const cfg = {
  actor: () => (process.env.APIFY_TEMU_ACTOR || 'memo23~temu-scraper').trim(),
  limit: () => Math.min(100, Math.max(1, Number(process.env.APIFY_TEMU_LIMIT || 20))),
  price: () => Math.max(0, Number(process.env.APIFY_TEMU_PRICE || 0.0015)),
  start: () => Math.max(0, Number(process.env.APIFY_TEMU_START ?? 0.005)),
};

const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };

/** One actor result → the few fields SentryVo uses. */
function normaliseProduct(item) {
  const price = num(item.price);
  const marketPrice = num(item.marketPrice);
  const currency = String(item.currency || '').toUpperCase();
  const symbol = { USD: '$', GBP: '£', EUR: '€', CAD: 'CA$', AUD: 'A$' }[currency];
  let discount = num(String(item.discountText || '').match(/(\d{1,2})\s?%/)?.[1]);
  if (!discount && price && marketPrice && marketPrice > price) discount = Math.round((1 - price / marketPrice) * 100);
  return {
    id: String(item.goodsId || item.goods_id || ''),
    url: String(item.url || item.link_url || '').trim(),
    title: String(item.title || '').replace(/\s+/g, ' ').trim(),
    sellerUrl: String(item.sellerUrl || item.mall_link || '').trim(),
    price,
    priceText: price ? (symbol ? `${symbol}${price.toFixed(2)}` : String(item.priceStr || `${price} ${currency}`).trim()) : String(item.priceStr || '').trim(),
    discountPercent: discount || null,
    soldCount: num(item.soldQuantity),
    soldText: String(item.soldText || '').trim(),
  };
}

/**
 * Search Temu for a brand.
 * Returns { status, message, products, costUsd }.
 * status: 'ok' | 'off' | 'limit' | 'failed' | 'unsupported'
 */
async function searchTemu({ brand, country }) {
  const market = MARKETS[String(country || '').toLowerCase()];
  if (!market) {
    return { status: 'unsupported', message: `Temu skipped: no Temu store set up for "${String(country || '').toUpperCase()}".`, products: [], costUsd: 0 };
  }
  const run = await runActor({
    label: 'Temu search',
    actor: cfg.actor(),
    maxItems: cfg.limit(),
    price: cfg.price(),
    fixedUsd: cfg.start(),
    input: (n) => ({ searchQueries: [brand], market, maxItems: n, maxItemsPerSearch: n, sort: 'relevance', includeDetails: false, includeReviewSummary: false }),
  });
  if (run.status !== 'ok') {
    const lead = run.status === 'off' ? 'Temu search is off' : run.status === 'limit' ? 'Temu skipped' : 'Temu search failed';
    return { status: run.status, message: `${lead}: ${run.reason}.`, products: [], costUsd: 0 };
  }
  const seen = new Set();
  const products = [];
  for (const it of run.items) {
    if (it.error || (it.rowType && it.rowType !== 'product')) continue;
    const p = normaliseProduct(it);
    const key = p.id || p.url;
    if (!p.url || seen.has(key)) continue;
    seen.add(key);
    products.push(p);
  }
  const blocked = products.length === 0 ? ' Temu sometimes blocks searches, so try again later or check by hand.' : '';
  return { status: 'ok', message: `${products.length} Temu product(s) found for "${brand}" (${market.toUpperCase()} store).${blocked} ${costLine(run)}`, products, costUsd: run.costUsd };
}

module.exports = { searchTemu, normaliseProduct, MARKETS };
