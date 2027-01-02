/**
 * Facebook and Instagram ads search for the admin Marketplace check,
 * through Apify's "Facebook Ads Library Scraper" actor
 * (https://apify.com/apify/facebook-ads-scraper).
 *
 * It opens a Meta Ad Library keyword search for the brand and returns the
 * active ads it finds: who runs the ad (the Facebook page), the ad text and
 * the website the ad sends people to. marketplace.js turns these into rows
 * with warning signs, next to the Google results from Serper.
 *
 * Settings (Render → Environment), besides APIFY_TOKEN and
 * APIFY_MONTHLY_LIMIT_USD (shared, see apify.js):
 *   APIFY_FB_ADS_ACTOR       actor to use (default apify~facebook-ads-scraper)
 *   APIFY_FB_ADS_LIMIT       ads per check (default 20, max 100)
 *   APIFY_FB_AD_PRICE        USD per ad, for the spend estimate (default 0.0058)
 *
 * If anything fails, the check still returns the Google results and says
 * why ads are missing.
 */
const { runActor, costLine } = require('./apify');

const cfg = {
  actor: () => (process.env.APIFY_FB_ADS_ACTOR || 'apify~facebook-ads-scraper').trim(),
  limit: () => Math.min(100, Math.max(1, Number(process.env.APIFY_FB_ADS_LIMIT || 20))),
  price: () => Math.max(0, Number(process.env.APIFY_FB_AD_PRICE || 0.0058)),
};

/** The Meta Ad Library keyword search the actor opens. */
function adLibraryUrl(query, country) {
  const c = /^[a-z]{2}$/i.test(country || '') ? country.toUpperCase() : 'ALL';
  const p = new URLSearchParams({
    active_status: 'active', ad_type: 'all', country: c, is_targeted_country: 'false',
    media_type: 'all', q: query, search_type: 'keyword_unordered',
  });
  return `https://www.facebook.com/ads/library/?${p.toString()}`;
}

// Catalogue ads hold placeholders such as "{{product.name}}" instead of text.
const real = (v) => { const t = String(v || '').replace(/\{\{[^}]*\}\}/g, '').replace(/\s+/g, ' ').trim(); return t; };

/** One actor result → the few fields SentryVo uses. */
function normaliseAd(item) {
  const snap = item.snapshot || {};
  const cards = Array.isArray(snap.cards) ? snap.cards : [];
  const card = cards.find((c) => c && (c.linkUrl || real(c.body) || real(c.title))) || {};
  const id = String(item.adArchiveID || item.adArchiveId || item.adId || '');
  const text = real(snap.body && snap.body.text) || real(card.body);
  const platforms = (Array.isArray(item.publisherPlatform) ? item.publisherPlatform : [])
    .map((p) => String(p).charAt(0) + String(p).slice(1).toLowerCase());
  return {
    id,
    adUrl: id ? `https://www.facebook.com/ads/library/?id=${encodeURIComponent(id)}` : '',
    pageName: String(snap.pageName || item.pageName || '').trim(),
    pageUrl: String(snap.pageProfileUri || item.facebookUrl || '').trim(),
    title: real(snap.title) || real(card.title),
    text,
    linkUrl: String(snap.linkUrl || card.linkUrl || '').trim(),
    startDate: String(item.startDateFormatted || '').slice(0, 10),
    platforms,
  };
}

/**
 * Search active Facebook and Instagram ads for a brand.
 * Returns { status, message, ads, costUsd }.
 * status: 'ok' | 'off' (no token) | 'limit' (monthly limit reached) | 'failed'
 */
async function searchFacebookAds({ brand, country }) {
  const run = await runActor({
    label: 'Facebook ads search',
    actor: cfg.actor(),
    maxItems: cfg.limit(),
    price: cfg.price(),
    input: (n) => ({ startUrls: [{ url: adLibraryUrl(brand, country) }], resultsLimit: n, activeStatus: 'active' }),
  });
  if (run.status !== 'ok') {
    const lead = run.status === 'off' ? 'Facebook ads search is off' : run.status === 'limit' ? 'Facebook ads skipped' : 'Facebook ads search failed';
    return { status: run.status, message: `${lead}: ${run.reason}. Google results only.`, ads: [], costUsd: 0 };
  }
  const seen = new Set();
  const ads = [];
  for (const it of run.items) {
    if (it.error) continue;
    const ad = normaliseAd(it);
    const key = ad.id || `${ad.pageName}|${ad.linkUrl}|${ad.text.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ads.push(ad);
  }
  return { status: 'ok', message: `${ads.length} active Facebook/Instagram ad(s) found for "${brand}". ${costLine(run)}`, ads, costUsd: run.costUsd };
}

module.exports = { searchFacebookAds, normaliseAd, adLibraryUrl };
