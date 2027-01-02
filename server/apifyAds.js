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
 * Settings (Render → Environment):
 *   APIFY_TOKEN              required; without it the ads search is skipped
 *   APIFY_FB_ADS_ACTOR       actor to use (default apify~facebook-ads-scraper)
 *   APIFY_FB_ADS_LIMIT       ads per check (default 20, max 100)
 *   APIFY_FB_AD_PRICE        USD per ad, for the spend estimate (default 0.0058)
 *   APIFY_MONTHLY_LIMIT_USD  stop using Apify for the month past this (default 4)
 *
 * Cost control: the spend is an estimate (ads returned × APIFY_FB_AD_PRICE),
 * kept per calendar month in app_state. Each run also passes
 * maxTotalChargeUsd to Apify, so a single run can never cost more than the
 * money left under the monthly limit. If anything fails, the check still
 * returns the Google results and says why ads are missing.
 */
const db = require('./db');

const API = 'https://api.apify.com/v2';
const STATE_KEY = 'apify_spend';
const RUN_TIMEOUT_SECS = 150;

const cfg = {
  token: () => (process.env.APIFY_TOKEN || '').trim(),
  actor: () => (process.env.APIFY_FB_ADS_ACTOR || 'apify~facebook-ads-scraper').trim().replace('/', '~'),
  limit: () => Math.min(100, Math.max(1, Number(process.env.APIFY_FB_ADS_LIMIT || 20))),
  price: () => Math.max(0, Number(process.env.APIFY_FB_AD_PRICE || 0.0058)),
  monthlyLimit: () => Math.max(0, Number(process.env.APIFY_MONTHLY_LIMIT_USD ?? 4)),
};

const thisMonth = () => new Date().toISOString().slice(0, 7);

async function getSpend() {
  try {
    const raw = await db.getAppState(STATE_KEY);
    const s = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (s && s.month === thisMonth()) return Number(s.usd) || 0;
  } catch (e) { /* no record yet */ }
  return 0;
}

async function addSpend(usd) {
  const total = (await getSpend()) + usd;
  await db.setAppState(STATE_KEY, JSON.stringify({ month: thisMonth(), usd: Math.round(total * 10000) / 10000 }));
  return total;
}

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
 * Returns { status, message, ads, costUsd, spentThisMonth, monthlyLimit }.
 * status: 'ok' | 'off' (no token) | 'limit' (monthly limit reached) | 'failed'
 */
async function searchFacebookAds({ brand, country }) {
  const monthlyLimit = cfg.monthlyLimit();
  const base = { ads: [], costUsd: 0, monthlyLimit };
  if (!cfg.token()) {
    return { ...base, status: 'off', message: 'Facebook ads search is off: APIFY_TOKEN is not set in Render.', spentThisMonth: 0 };
  }
  const spent = await getSpend();
  const left = monthlyLimit - spent;
  const limit = cfg.limit();
  const price = cfg.price();
  if (left < price * 5) {
    return { ...base, status: 'limit', message: `Facebook ads skipped: this month's Apify limit of $${monthlyLimit.toFixed(2)} is reached (about $${spent.toFixed(2)} used). Google results only.`, spentThisMonth: spent };
  }
  const maxItems = Math.max(1, Math.min(limit, Math.floor(left / Math.max(price, 0.0001))));
  const input = { startUrls: [{ url: adLibraryUrl(brand, country) }], resultsLimit: maxItems, activeStatus: 'active' };
  const qs = new URLSearchParams({ timeout: String(RUN_TIMEOUT_SECS), maxItems: String(maxItems), maxTotalChargeUsd: Math.max(0.01, left).toFixed(2), clean: 'true' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), (RUN_TIMEOUT_SECS + 20) * 1000);
  try {
    const res = await fetch(`${API}/acts/${encodeURIComponent(cfg.actor())}/run-sync-get-dataset-items?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: ctrl.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const why = (body && body.error && (body.error.message || body.error.type)) || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) throw new Error(`Apify refused the token (${why}). Check APIFY_TOKEN in Render.`);
      if (res.status === 402) throw new Error(`Apify credit used up (${why}).`);
      throw new Error(why);
    }
    const items = Array.isArray(body) ? body : [];
    const seen = new Set();
    const ads = [];
    for (const it of items) {
      if (!it || it.error) continue;
      const ad = normaliseAd(it);
      const key = ad.id || `${ad.pageName}|${ad.linkUrl}|${ad.text.slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ads.push(ad);
    }
    const costUsd = items.length * price;
    const spentThisMonth = costUsd ? await addSpend(costUsd) : spent;
    return {
      status: 'ok',
      message: `${ads.length} active Facebook/Instagram ad(s) found for "${brand}". Estimated Apify cost $${costUsd.toFixed(2)}; about $${spentThisMonth.toFixed(2)} of $${monthlyLimit.toFixed(2)} used this month.`,
      ads, costUsd, spentThisMonth, monthlyLimit,
    };
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'the search took too long' : String(err.message).replace(/\.+$/, '');
    console.warn('Apify Facebook ads search failed:', msg);
    return { ...base, status: 'failed', message: `Facebook ads search failed: ${msg}. Google results only.`, spentThisMonth: spent };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { searchFacebookAds, normaliseAd, adLibraryUrl };
