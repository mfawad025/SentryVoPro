/**
 * TikTok Shop search for the admin Marketplace check, through the Apify
 * actor "TikTok Shop Scraper" by harshmaur
 * (https://apify.com/harshmaur/tiktok-shop-scraper).
 *
 * It searches TikTok Shop for the brand name, as a shopper would, and
 * returns each product with its seller, price and link. marketplace.js
 * turns these into rows with warning signs (tiktokRows).
 *
 * Settings (Render → Environment), besides APIFY_TOKEN and
 * APIFY_MONTHLY_LIMIT_USD (shared, see apify.js):
 *   APIFY_TIKTOK_SHOP_ACTOR    actor to use (default harshmaur~tiktok-shop-scraper)
 *   APIFY_TIKTOK_SHOP_LIMIT    products per check (default 20, max 100)
 *   APIFY_TIKTOK_SHOP_DETAILS  'false' for listing cards only: cheaper, but
 *                              the seller may be missing (default true)
 *   APIFY_TIKTOK_SHOP_PRICE    USD per product for the spend estimate
 *                              (default 0.0035 with details, 0.002 without)
 *
 * TikTok Shop markets this tool supports: US, UK, Singapore, Malaysia,
 * Philippines, Thailand, Vietnam. For other countries the search is
 * skipped and the admin page says so.
 */
const { runActor, costLine } = require('./apify');

const MARKETS = { us: 'us', gb: 'gb', uk: 'gb', sg: 'sg', my: 'my', ph: 'ph', th: 'th', vn: 'vn' };

const details = () => String(process.env.APIFY_TIKTOK_SHOP_DETAILS || 'true').toLowerCase() !== 'false';
const cfg = {
  actor: () => (process.env.APIFY_TIKTOK_SHOP_ACTOR || 'harshmaur~tiktok-shop-scraper').trim(),
  limit: () => Math.min(100, Math.max(1, Number(process.env.APIFY_TIKTOK_SHOP_LIMIT || 20))),
  price: () => Math.max(0, Number(process.env.APIFY_TIKTOK_SHOP_PRICE || (details() ? 0.0035 : 0.002))),
};

const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };

/** One actor result → the few fields SentryVo uses. */
function normaliseProduct(item) {
  const seller = item.seller && typeof item.seller === 'object' ? item.seller : {};
  const currency = String(item.currency || '').toUpperCase();
  const price = num(item.price);
  const symbol = { USD: '$', GBP: '£', EUR: '€' }[currency] || '';
  return {
    id: String(item.productId || ''),
    url: String(item.url || item.productUrl || '').trim(),
    title: String(item.title || item.productName || '').replace(/\s+/g, ' ').trim(),
    brand: String(item.brand || '').trim(),
    sellerName: String(seller.name || item.sellerName || item.shopName || '').trim(),
    sellerUrl: String(seller.url || item.shopUrl || '').trim(),
    price,
    priceText: String(item.priceText || (price ? `${symbol || currency + ' '}${price}` : '')).trim(),
    originalPrice: num(item.originalPrice),
    discountPercent: num(item.discountPercent),
    soldCount: num(item.soldCount ?? item.salesVolume),
    market: String(item.market || '').toLowerCase(),
  };
}

/**
 * Search TikTok Shop for a brand.
 * Returns { status, message, products, costUsd }.
 * status: 'ok' | 'off' | 'limit' | 'failed' | 'unsupported'
 */
async function searchTikTokShop({ brand, country }) {
  const market = MARKETS[String(country || '').toLowerCase()];
  if (!market) {
    return { status: 'unsupported', message: `TikTok Shop skipped: this tool covers the US, UK, Singapore, Malaysia, Philippines, Thailand and Vietnam, not "${String(country || '').toUpperCase()}".`, products: [], costUsd: 0 };
  }
  const run = await runActor({
    label: 'TikTok Shop search',
    actor: cfg.actor(),
    maxItems: cfg.limit(),
    price: cfg.price(),
    input: (n) => ({ searchQueries: [brand], market, maxProductsPerSource: n, scrapeProductDetails: details(), searchSort: 'relevance' }),
  });
  if (run.status !== 'ok') {
    const lead = run.status === 'off' ? 'TikTok Shop search is off' : run.status === 'limit' ? 'TikTok Shop skipped' : 'TikTok Shop search failed';
    return { status: run.status, message: `${lead}: ${run.reason}.`, products: [], costUsd: 0 };
  }
  const seen = new Set();
  const products = [];
  for (const it of run.items) {
    if (it.error || (it.dataType && it.dataType !== 'product')) continue;
    const p = normaliseProduct(it);
    const key = p.id || p.url;
    if (!p.url || seen.has(key)) continue;
    seen.add(key);
    products.push(p);
  }
  return { status: 'ok', message: `${products.length} TikTok Shop product(s) found for "${brand}" (${market.toUpperCase()}). ${costLine(run)}`, products, costUsd: run.costUsd };
}

module.exports = { searchTikTokShop, normaliseProduct, MARKETS };
