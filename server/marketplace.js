/**
 * Marketplace check (admin only, admin-marketplace-check.html).
 *
 * For a brand that is not (yet) a client: search Google for listings of the
 * brand on marketplaces, Google Shopping and other shops, and mark warning
 * signs so the admin knows which links to look at first. Nothing is saved,
 * reported or emailed. A flag is only a reason to look: a cheap listing can
 * be a genuine reseller, and only a person can judge that.
 *
 * Cost: about 12 Serper searches per check (each up to 2 credits), plus
 * one Google Lens search per product photo (at most 4).
 *
 * Facebook and Instagram ads: when APIFY_TOKEN is set, the active ads for
 * the brand in the Meta Ad Library are fetched through Apify (apifyAds.js)
 * at the same time as the Google searches, and shown as extra rows
 * ("Meta Ad Library") with their own warning signs (see adRows below).
 *
 * TikTok Shop: with APIFY_TOKEN set, TikTok Shop is searched for the
 * brand through Apify (apifyTikTokShop.js) at the same time, and products
 * are shown as "TikTok Shop" rows (see tiktokRows below). Google results for
 * the same TikTok Shop product are dropped so it isn't listed twice.
 *
 * Temu: also through Apify (apifyTemu.js). Temu doesn't show seller names
 * in search and most brands don't sell there, so every Temu listing that
 * names the brand is at least "check" (see temuRows below).
 *
 * Photo search: the admin can give up to 3 links to the brand's own product
 * photos or product pages. Each photo goes through Google Lens; every match
 * is downloaded and fingerprinted (fingerprint.js) and counts as the same
 * photo only if it is within MARKETPLACE_PHOTO_MAX_DISTANCE bits. Copied
 * photos are a common sign of a counterfeit listing, but authorised
 * resellers often use the brand's photos too.
 */
const gs = require('./googleSearch');
const fingerprint = require('./fingerprint');
const { profileHandle } = require('./constants');
const { searchFacebookAds } = require('./apifyAds');
const { searchTikTokShop } = require('./apifyTikTokShop');
const { searchTemu } = require('./apifyTemu');

// Host suffix -> marketplace name. Matching is on the end of the host, so
// "ebay.co.uk" and "www.amazon.de" both count.
const MARKETPLACES = [
  ['amazon.', 'Amazon'], ['ebay.', 'eBay'], ['walmart.com', 'Walmart'], ['etsy.com', 'Etsy'],
  ['aliexpress.', 'AliExpress'], ['alibaba.com', 'Alibaba'], ['temu.com', 'Temu'], ['dhgate.com', 'DHgate'],
  ['shopee.', 'Shopee'], ['lazada.', 'Lazada'], ['tiktok.com', 'TikTok'], ['mercadolibre.', 'Mercado Libre'],
  ['wish.com', 'Wish'], ['target.com', 'Target'], ['facebook.com', 'Facebook'], ['instagram.com', 'Instagram'],
  ['poshmark.com', 'Poshmark'], ['mercari.com', 'Mercari'], ['depop.com', 'Depop'], ['vinted.', 'Vinted'],
  ['carousell.', 'Carousell'], ['rakuten.', 'Rakuten'], ['noon.com', 'Noon'], ['daraz.', 'Daraz'], ['joom.com', 'Joom'],
];
// Social platforms: only profile pages whose account name contains the
// brand are kept (possible impersonation accounts). Posts and videos are
// usually reviews or fans, so they are dropped.
const SOCIAL = [['instagram.com', 'Instagram'], ['threads.net', 'Threads'], ['facebook.com', 'Facebook'], ['tiktok.com', 'TikTok'],
  ['x.com', 'X'], ['twitter.com', 'X'], ['youtube.com', 'YouTube'], ['pinterest.com', 'Pinterest']];
const SELLING_WORDS = /(official|shop|store|sale|outlet|deal|discount|cheap|wholesale|mall|global|usa|uk|offic)/i;

function socialOf(host) {
  const hit = SOCIAL.find(([d]) => hostMatches(host, d));
  return hit ? hit[1] : null;
}

// TikTok Shop and Facebook Marketplace product pages are listings, not accounts.
function isSocialListing(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    return hostMatches(host, 'shop.tiktok.com') || /\/view\/product\//.test(u.pathname) || /\/marketplace\/item\//.test(u.pathname);
  } catch { return false; }
}

function normHandle(v) {
  let h = String(v || '').trim();
  if (/^https?:\/\//i.test(h)) h = profileHandle(h) || '';
  return h.replace(/^@/, '').toLowerCase().replace(/[^a-z0-9._]/g, '');
}

// Marketplaces where counterfeits are reported most often; a listing there
// gets a small extra weight, never a flag on its own.
const HIGH_RISK_MARKETS = ['AliExpress', 'Alibaba', 'Temu', 'DHgate', 'Wish', 'Joom'];
// Sites that only talk about products (reviews, news, social posts).
const IGNORE_HOSTS = ['youtube.com', 'reddit.com', 'pinterest.com', 'quora.com', 'wikipedia.org', 'x.com', 'twitter.com',
  'lemon8-app.com', 'medium.com', 'substack.com', 'google.com', 'trustpilot.com'];
const RISKY_WORDS = /\b(replica|replicas|dupe|dupes|1:1|copy|copies|knock-?off|inspired by|imitation|wholesale|bulk|clearance|liquidation|outlet|factory direct)\b/i;
const MAX_RESULTS = 150;
const MAX_PHOTO_LINKS = 3;
const MAX_PHOTOS = 4;
const MAX_PHOTO_DOWNLOADS = 40;
const PHOTO_BATCH = 8;
const PHOTO_MIN_SIZE = 150;
const PHOTO_MAX_DISTANCE = Math.max(0, Number(process.env.MARKETPLACE_PHOTO_MAX_DISTANCE ?? 5));
const IMAGE_URL = /\.(jpe?g|png|webp|avif|gif)(\?|#|$)/i;

function cleanList(text, max = 20) {
  return String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).slice(0, max);
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

function hostMatches(host, domain) {
  const d = domain.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').toLowerCase();
  return !!d && (host === d || host.endsWith(`.${d}`));
}

function marketplaceOf(host) {
  for (const [suffix, name] of MARKETPLACES) {
    if (suffix.endsWith('.') ? host.includes(suffix) && (host.startsWith(suffix) || host.includes(`.${suffix}`)) : hostMatches(host, suffix)) return name;
  }
  return null;
}

// "$12.99", "US$ 9", "£4.50", "1,299.00 USD" -> 12.99 / 9 / 4.5 / 1299
function parsePrice(text) {
  const m = String(text || '').match(/(?:US\$|\$|£|€|USD|GBP|EUR)\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)\s?(?:USD|GBP|EUR)/i);
  if (!m) return null;
  const n = Number((m[1] || m[2]).replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function brandToken(brand) {
  return String(brand || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function mentionsBrand(brand, ...fields) {
  const token = brandToken(brand);
  if (token.length < 3) return false;
  return fields.some((f) => String(f || '').toLowerCase().replace(/[^a-z0-9]/g, '').includes(token));
}

// The website's free scan for brands: a short version (5 web searches and
// 1 Shopping search) of the admin check, so it answers in a few seconds.
function buildQuickQueries(brand) {
  const b = `"${brand}"`;
  return {
    web: [
      `${b} site:amazon.com`,
      `${b} (site:ebay.com OR site:walmart.com OR site:etsy.com OR site:target.com)`,
      `${b} (site:aliexpress.com OR site:aliexpress.us OR site:temu.com OR site:dhgate.com OR site:alibaba.com)`,
      `${b} shop -site:amazon.com -site:ebay.com -site:walmart.com`,
      `${b} (site:instagram.com OR site:facebook.com OR site:tiktok.com OR site:x.com)`,
    ],
    shopping: [b],
  };
}

function buildQueries(brand, product) {
  const p = product ? ` "${product}"` : '';
  const b = `"${brand}"${p}`;
  return {
    web: [
      `${b} site:amazon.com`,
      `${b} (site:ebay.com OR site:ebay.co.uk OR site:ebay.de)`,
      `${b} (site:walmart.com OR site:target.com OR site:etsy.com)`,
      `${b} (site:aliexpress.com OR site:aliexpress.us OR site:temu.com OR site:dhgate.com OR site:alibaba.com)`,
      `${b} (site:shopee.sg OR site:shopee.com.my OR site:shopee.ph OR site:lazada.sg OR site:lazada.com.ph)`,
      `${b} (site:tiktok.com OR site:mercari.com OR site:poshmark.com OR site:depop.com)`,
      `${b} (replica OR dupe OR "1:1" OR wholesale OR clearance)`,
      `${b} (outlet OR sale OR "official store" OR discount) -site:amazon.com -site:ebay.com`,
      `"${brand}" shop -site:amazon.com -site:ebay.com -site:walmart.com`,
      `"${brand}" (site:instagram.com OR site:facebook.com OR site:threads.net)`,
      `"${brand}" (site:tiktok.com OR site:x.com OR site:youtube.com OR site:pinterest.com)`,
    ],
    shopping: [b, `"${brand}"`],
  };
}

// The brand's own product photos: direct image links are used as they
// are; for a product page, its preview images (og:image and large <img>).
async function resolvePhotos(links) {
  const photos = [];
  for (const link of links.slice(0, MAX_PHOTO_LINKS)) {
    if (!/^https?:\/\//i.test(link)) continue;
    const urls = IMAGE_URL.test(link) ? [link] : (await fingerprint.getPageImageUrls(link).catch(() => [])).slice(0, 2);
    for (const u of urls) if (!photos.includes(u) && photos.length < MAX_PHOTOS) photos.push(u);
  }
  return photos;
}

// Google Lens for each photo, then a fingerprint check of every match.
// Returns { matches: [{ url, title, verified, distance, photo }], queries, failed, photos }.
async function searchCopiedPhotos(links, skipHosts) {
  const photos = await resolvePhotos(links);
  const out = { matches: [], queries: 0, failed: 0, photos: photos.length };
  let downloads = MAX_PHOTO_DOWNLOADS;
  const seen = new Map();
  for (const photo of photos) {
    out.queries++;
    let lens;
    try { lens = await gs.searchGoogleLens(photo); } catch (err) {
      out.failed++;
      console.warn(`Marketplace photo search failed (${photo}):`, err.message);
      continue;
    }
    const ref = await fingerprint.hashImageUrl(photo).catch(() => null);
    const compareTo = ref ? [ref.hash, ref.flippedHash] : [];
    const fresh = lens.filter((r) => {
      const host = hostOf(r.url);
      if (!host || seen.has(r.url) || skipHosts.some((d) => hostMatches(host, d))) return false;
      return !IGNORE_HOSTS.some((d) => hostMatches(host, d));
    });
    for (let i = 0; i < fresh.length; i += PHOTO_BATCH) {
      const batch = fresh.slice(i, i + PHOTO_BATCH);
      const hashes = await Promise.all(batch.map(async (r) => {
        if (!compareTo.length || downloads <= 0 || !(r.image || r.thumbnail)) return null;
        downloads--;
        return (r.image && await fingerprint.hashImageUrl(r.image, { minSize: PHOTO_MIN_SIZE }).catch(() => null))
          || (r.thumbnail && await fingerprint.hashImageUrl(r.thumbnail, { minSize: PHOTO_MIN_SIZE }).catch(() => null));
      }));
      batch.forEach((r, j) => {
        const distance = fingerprint.bestMatch(hashes[j], compareTo, PHOTO_MAX_DISTANCE);
        const prev = seen.get(r.url);
        if (prev && (!prev.verified || distance === null)) return;
        const m = { url: r.url, title: r.title || '', verified: distance !== null, distance, photo };
        seen.set(r.url, m);
      });
    }
  }
  out.matches = [...seen.values()];
  return out;
}

const BIG_DISCOUNT = /\b([5-9]\d)\s?%\s?off\b|\b(up to|save)\s([5-9]\d)\s?%/i;

/**
 * Facebook/Instagram ads → result rows. An ad is "official" only if it runs
 * from one of the brand's listed accounts, or from a page named exactly
 * like the brand that sends people to an official site. Everything else is
 * a reason to look, never proof: retailers and affiliates advertise brands
 * they sell, too.
 */
function adRows(ads, { brand, official, officialAccounts, authorised, normalPrice }) {
  const token = brandToken(brand);
  return ads.filter((ad) => mentionsBrand(brand, ad.pageName, ad.title, ad.text, ad.linkUrl, ad.pageUrl)).map((ad) => {
    const flags = [];
    let score = 0;
    const handle = ad.pageUrl ? normHandle(ad.pageUrl) : '';
    const linkHost = hostOf(ad.linkUrl);
    const linkOfficial = !!linkHost && official.some((d) => hostMatches(linkHost, d));
    const pageToken = brandToken(ad.pageName);
    const isOfficialPage = (handle && officialAccounts.includes(handle)) || (!!pageToken && pageToken === token && (linkOfficial || !linkHost));
    const isAuthorised = !isOfficialPage && !!ad.pageName && authorised.some((a) => ad.pageName.toLowerCase().includes(a));
    const all = `${ad.title} ${ad.text}`;
    const priceText = (all.match(/(?:US\$|\$|£|€)\s?\d[\d,]*(?:\.\d{1,2})?/) || [''])[0];
    const price = parsePrice(priceText);
    const market = linkHost ? marketplaceOf(linkHost) : null;
    if (!isOfficialPage && !isAuthorised) {
      if (pageToken.includes(token) && token.length >= 3) {
        flags.push(`Advertiser "${ad.pageName}" uses the brand name and is not listed as official`);
        score += 2;
      } else {
        flags.push(`Advertiser "${ad.pageName || 'unknown'}" is not the brand's official page`);
        score += 1;
      }
      if (linkHost && !linkOfficial) {
        if (!market && token.length >= 3 && linkHost.replace(/[^a-z0-9]/g, '').includes(token)) {
          flags.push(`Ad sends people to ${linkHost}, which uses the brand name but is not an official site`);
          score += 3;
        } else if (market && HIGH_RISK_MARKETS.includes(market)) {
          flags.push(`Ad sends people to a ${market} listing`);
          score += 2;
        } else if (!market) {
          flags.push(`Ad sends people to ${linkHost}, which is not an official site`);
          score += 1;
        }
      } else if (linkOfficial) {
        flags.push('Ad links to the official site (may be a reseller or affiliate)');
      }
      if (normalPrice && price && price < normalPrice * 0.6) {
        flags.push(`Ad shows ${priceText}, under 60% of the normal ${normalPrice} (check pack size)`);
        score += 3;
      }
      if (RISKY_WORDS.test(all)) {
        flags.push(`Ad text says "${(all.match(RISKY_WORDS) || [''])[0]}"`);
        score += 2;
      } else if (BIG_DISCOUNT.test(all)) {
        flags.push(`Ad offers a big discount ("${(all.match(BIG_DISCOUNT) || [''])[0]}")`);
        score += 1;
      }
    }
    const shown = ad.title || ad.text.slice(0, 110) + (ad.text.length > 110 ? '…' : '');
    return {
      url: ad.adUrl || ad.linkUrl,
      title: `Ad by ${ad.pageName || 'unknown advertiser'}${shown ? ': ' + shown : ''}`,
      site: ad.platforms.length ? `${ad.platforms.join(', ')} ads` : 'Facebook/Instagram ads',
      kind: 'ad',
      handle: handle || '',
      seller: ad.pageName,
      price: priceText,
      source: 'Meta Ad Library',
      landing: ad.linkUrl,
      advertiserUrl: ad.pageUrl,
      startDate: ad.startDate,
      status: isOfficialPage ? 'official' : isAuthorised ? 'authorised' : score >= 3 ? 'review_first' : score > 0 ? 'check' : 'no_signs',
      flags,
      score,
    };
  });
}

/**
 * TikTok Shop products → result rows. A search for the brand also returns
 * other brands' products, so a product is kept only if its title, brand or
 * seller names the brand. "Official" only when the seller's name is exactly
 * the brand; a seller in the authorised list is "authorised".
 */
function tiktokRows(products, { brand, authorised, normalPrice }) {
  const token = brandToken(brand);
  return products.filter((p) => mentionsBrand(brand, p.title, p.brand, p.sellerName)).map((p) => {
    const flags = [];
    let score = 0;
    const sellerToken = brandToken(p.sellerName);
    const isOfficial = !!sellerToken && sellerToken === token;
    const isAuthorised = !isOfficial && !!p.sellerName && authorised.some((a) => p.sellerName.toLowerCase().includes(a));
    const listedBrand = brandToken(p.brand);
    if (!isOfficial && !isAuthorised) {
      if (token.length >= 3 && sellerToken.includes(token)) {
        flags.push(`Seller "${p.sellerName}" uses the brand name and is not listed as official or authorised`);
        score += 2;
      }
      if (listedBrand && token.length >= 3 && !listedBrand.includes(token) && !token.includes(listedBrand) && mentionsBrand(brand, p.title)) {
        flags.push(`Listed under another brand ("${p.brand}") but uses the brand name in the title`);
        score += 2;
      }
      if (normalPrice && p.price && p.price < normalPrice * 0.6) {
        flags.push(`Price ${p.priceText} is under 60% of the normal ${normalPrice} (check pack size)`);
        score += 3;
      } else if (p.discountPercent && p.discountPercent >= 50) {
        flags.push(`${Math.round(p.discountPercent)}% discount`);
        score += 1;
      }
      if (RISKY_WORDS.test(p.title)) {
        flags.push(`Title says "${(p.title.match(RISKY_WORDS) || [''])[0]}"`);
        score += 2;
      }
    }
    return {
      url: p.url,
      title: p.title,
      site: 'TikTok Shop',
      kind: 'listing',
      handle: '',
      seller: p.sellerName,
      price: p.priceText,
      source: 'TikTok Shop',
      advertiserUrl: p.sellerUrl,
      note: p.soldCount ? `${Math.round(p.soldCount).toLocaleString('en-US')} sold` : '',
      productId: p.id,
      status: isOfficial ? 'official' : isAuthorised ? 'authorised' : score >= 3 ? 'review_first' : score > 0 ? 'check' : 'no_signs',
      flags,
      score,
    };
  });
}

/**
 * Temu products → result rows. Kept only when the title names the brand.
 * No seller names on Temu, so nothing is marked official or authorised;
 * a brand that does sell on Temu will see its own listings as "check".
 */
function temuRows(products, { brand, normalPrice }) {
  return products.filter((p) => mentionsBrand(brand, p.title)).map((p) => {
    const flags = ['Temu listing that uses the brand name (most brands don\'t sell on Temu; Temu doesn\'t show the seller\'s name)'];
    let score = 1;
    if (normalPrice && p.price && p.price < normalPrice * 0.6) {
      flags.push(`Price ${p.priceText} is under 60% of the normal ${normalPrice} (check pack size)`);
      score += 3;
    } else if (p.discountPercent && p.discountPercent >= 50) {
      flags.push(`${Math.round(p.discountPercent)}% discount`);
      score += 1;
    }
    if (RISKY_WORDS.test(p.title)) {
      flags.push(`Title says "${(p.title.match(RISKY_WORDS) || [''])[0]}"`);
      score += 2;
    }
    return {
      url: p.url,
      title: p.title,
      site: 'Temu',
      kind: 'listing',
      handle: '',
      seller: '',
      price: p.priceText,
      source: 'Temu',
      advertiserUrl: p.sellerUrl,
      note: p.soldText || (p.soldCount ? `${Math.round(p.soldCount).toLocaleString('en-US')} sold` : ''),
      productId: p.id,
      status: score >= 3 ? 'review_first' : 'check',
      flags,
      score,
    };
  });
}

/**
 * input: { brand, product, officialSites (text), authorisedSellers (text),
 *          normalPrice (number, same currency as the country), country }
 * Returns { results: [...], queries, failed }.
 */
async function runMarketplaceCheck(input) {
  const brand = String(input.brand || '').trim();
  const product = String(input.product || '').trim();
  const gl = /^[a-z]{2}$/i.test(input.country || '') ? input.country.toLowerCase() : 'us';
  const official = cleanList(input.officialSites);
  const authorised = cleanList(input.authorisedSellers).map((s) => s.toLowerCase());
  const normalPrice = Number(input.normalPrice) > 0 ? Number(input.normalPrice) : null;
  const photoLinks = cleanList(input.photoLinks, MAX_PHOTO_LINKS);
  const officialAccounts = cleanList(input.officialAccounts, 20).map(normHandle).filter(Boolean);
  const { web, shopping } = input.quick ? buildQuickQueries(brand) : buildQueries(brand, product);
  let failed = 0;
  const guard = (promise, q) => promise.catch((err) => { failed++; console.warn(`Marketplace check query failed ("${q}"):`, err.message); return []; });
  // The brand's own photo pages count as official for the photo search.
  const photoHosts = [...official, ...photoLinks.map(hostOf).filter(Boolean)];
  const wantAds = input.includeAds !== false && !input.quick;
  const wantTikTok = input.includeTikTok !== false && !input.quick;
  const wantTemu = input.includeTemu !== false && !input.quick;
  const [webAnswers, shopAnswers, photoSearch, adSearch, tiktokSearch, temuSearch] = await Promise.all([
    Promise.all(web.map((q) => guard(gs.searchGoogleWeb(q, { gl }), q))),
    Promise.all(shopping.map((q) => guard(gs.searchGoogleShopping(q, { gl }), q))),
    photoLinks.length ? searchCopiedPhotos(photoLinks, photoHosts) : Promise.resolve({ matches: [], queries: 0, failed: 0, photos: 0 }),
    wantAds ? searchFacebookAds({ brand, country: gl }).catch((e) => ({ status: 'failed', message: `Facebook ads search failed: ${e.message}`, ads: [] }))
      : Promise.resolve({ status: 'skipped', message: 'Facebook ads not included in this check.', ads: [] }),
    wantTikTok ? searchTikTokShop({ brand, country: gl }).catch((e) => ({ status: 'failed', message: `TikTok Shop search failed: ${e.message}`, products: [] }))
      : Promise.resolve({ status: 'skipped', message: 'TikTok Shop not included in this check.', products: [] }),
    wantTemu ? searchTemu({ brand, country: gl }).catch((e) => ({ status: 'failed', message: `Temu search failed: ${e.message}`, products: [] }))
      : Promise.resolve({ status: 'skipped', message: 'Temu not included in this check.', products: [] }),
  ]);

  const found = new Map();
  const add = (r, source) => {
    if (!r.url || found.size >= MAX_RESULTS) return;
    const host = hostOf(r.url);
    // Google Shopping often links to a google.com product page; keep those
    // and name them by the seller instead.
    const viaGoogle = source === 'Google Shopping' && hostMatches(host, 'google.com');
    const social = isSocialListing(r.url) ? null : socialOf(host);
    let handle = null;
    if (social) {
      handle = profileHandle(r.url);
      if (!handle || !normHandle(handle).replace(/[._]/g, '').includes(brandToken(brand))) return;
    } else if (!host || (!viaGoogle && IGNORE_HOSTS.some((d) => hostMatches(host, d)))) return;
    // Google Shopping links can be Google redirect pages; keep them, but the
    // brand must still appear in the title.
    if (!mentionsBrand(brand, r.title, r.snippet, r.url)) return;
    const key = r.url.split('#')[0];
    const prev = found.get(key);
    if (prev) { if (!prev.price && r.price) prev.price = r.price; if (!prev.seller && r.seller) prev.seller = r.seller; return; }
    found.set(key, { url: r.url, title: r.title || '', snippet: r.snippet || '', seller: r.seller || '', price: r.price || '', host, source, viaGoogle, social, handle });
  };
  webAnswers.flat().forEach((r) => add(r, 'Google search'));
  shopAnswers.flat().forEach((r) => add(r, 'Google Shopping'));
  // Photo matches: a copied photo is the reason to show the page, so the
  // brand name does not have to appear in it. Unconfirmed "similar" matches
  // are kept only on marketplaces or when the page names the brand.
  for (const m of photoSearch.matches) {
    const key = m.url.split('#')[0];
    const host = hostOf(m.url);
    const prev = found.get(key);
    if (prev) { prev.photo = m.verified ? 'verified' : (prev.photo || 'similar'); prev.photoDistance = m.distance; continue; }
    // Social posts that only look similar are usually people sharing the product.
    if (!m.verified && socialOf(host) && !isSocialListing(m.url)) continue;
    if (!m.verified && !marketplaceOf(host) && !mentionsBrand(brand, m.title, m.url)) continue;
    if (found.size >= MAX_RESULTS) break;
    found.set(key, { url: m.url, title: m.title, snippet: '', seller: '', price: '', host, source: 'Photo search', viaGoogle: false, photo: m.verified ? 'verified' : 'similar', photoDistance: m.distance });
  }

  const token = brandToken(brand);
  const results = [...found.values()].map((r) => {
    const flags = [];
    let score = 0;
    const isOfficial = official.some((d) => hostMatches(r.host, d)) || (r.social && officialAccounts.includes(normHandle(r.handle)));
    const market = marketplaceOf(r.host) || (r.viaGoogle ? marketplaceOf(String(r.seller || '').toLowerCase().replace(/[^a-z0-9.]/g, '')) : null);
    const sellerName = (r.seller || '').toLowerCase();
    const isAuthorised = !!sellerName && authorised.some((a) => sellerName.includes(a));
    const priceText = r.price || (r.snippet.match(/(?:US\$|\$|£|€)\s?\d[\d,]*(?:\.\d{1,2})?/) || [''])[0];
    const price = parsePrice(priceText);

    if (r.social && !isOfficial) {
      flags.push(`${r.social} account @${r.handle} uses the brand name and is not listed as official`);
      score += 2;
      if (SELLING_WORDS.test(normHandle(r.handle).replace(brandToken(brand), ''))) {
        flags.push(`Account name adds "${(normHandle(r.handle).replace(brandToken(brand), '').match(SELLING_WORDS) || [''])[0]}"`);
        score += 1;
      }
    } else if (!isOfficial && !isAuthorised) {
      if (normalPrice && price && price < normalPrice * 0.6) {
        flags.push(`Price ${priceText} is under 60% of the normal ${normalPrice} (check pack size)`);
        score += 3;
      }
      if (RISKY_WORDS.test(`${r.title} ${r.snippet}`)) {
        flags.push(`Title or text says "${(`${r.title} ${r.snippet}`.match(RISKY_WORDS) || [''])[0]}"`);
        score += 2;
      }
      if (!market && token.length >= 3 && r.host.replace(/[^a-z0-9]/g, '').includes(token)) {
        flags.push('Website address uses the brand name but is not an official site');
        score += 3;
      } else if (!market && r.viaGoogle && token.length >= 3 && String(r.seller || '').toLowerCase().replace(/[^a-z0-9]/g, '').includes(token)) {
        flags.push('Seller name uses the brand name but is not an official or authorised seller');
        score += 2;
      } else if (!market && r.source === 'Google Shopping') {
        flags.push('Shop that is not a marketplace or official site');
        score += 1;
      }
      if (r.photo === 'verified') {
        flags.push(`Uses the same photo as the brand's product photo${mentionsBrand(brand, r.title, r.url) ? '' : ', without naming the brand'}`);
        score += mentionsBrand(brand, r.title, r.url) ? 2 : 3;
      } else if (r.photo === 'similar') {
        flags.push('Google Lens: photo looks similar (not confirmed)');
        score += 1;
      }
      if (market && HIGH_RISK_MARKETS.includes(market)) {
        flags.push(`${market} listing (fakes are often reported there)`);
        score += 1;
      }
    }
    return {
      url: r.url,
      title: r.title,
      site: r.social || market || (r.viaGoogle ? (r.seller || 'Google Shopping') : r.host),
      kind: r.social ? 'social' : 'listing',
      handle: r.handle || '',
      seller: r.seller,
      price: priceText || '',
      source: r.source,
      status: isOfficial ? 'official' : isAuthorised ? 'authorised' : score >= 3 ? 'review_first' : score > 0 ? 'check' : 'no_signs',
      flags,
      score,
    };
  });
  results.push(...adRows(adSearch.ads || [], { brand, official, officialAccounts, authorised, normalPrice }));
  const tiktok = tiktokRows(tiktokSearch.products || [], { brand, authorised, normalPrice });
  const temu = temuRows(temuSearch.products || [], { brand, normalPrice });
  // Google can find the same TikTok Shop or Temu product; keep the richer Apify row.
  const dropGoogleCopies = (rows, source, hostRe) => {
    const ids = rows.map((r) => r.productId).filter((id) => id && id.length >= 10);
    if (!ids.length) return;
    for (let i = results.length - 1; i >= 0; i--) {
      if (results[i].source !== source && hostRe.test(results[i].url) && ids.some((id) => results[i].url.includes(id))) results.splice(i, 1);
    }
  };
  dropGoogleCopies(tiktok, 'TikTok Shop', /tiktok\.com/i);
  dropGoogleCopies(temu, 'Temu', /temu\.com/i);
  results.push(...tiktok, ...temu);
  const order = { review_first: 0, check: 1, no_signs: 2, authorised: 3, official: 4 };
  results.sort((a, b) => order[a.status] - order[b.status] || b.score - a.score || a.site.localeCompare(b.site));
  return {
    results,
    queries: web.length + shopping.length + photoSearch.queries,
    failed: failed + photoSearch.failed,
    photos: photoSearch.photos,
    photoMatches: photoSearch.matches.filter((m) => m.verified).length,
    ads: { status: adSearch.status, message: adSearch.message, count: (adSearch.ads || []).length, costUsd: adSearch.costUsd || 0 },
    tiktok: { status: tiktokSearch.status, message: tiktokSearch.message, count: tiktok.length, costUsd: tiktokSearch.costUsd || 0 },
    temu: { status: temuSearch.status, message: temuSearch.message, count: temu.length, costUsd: temuSearch.costUsd || 0 },
  };
}

module.exports = { adRows, tiktokRows, temuRows, buildQuickQueries, runMarketplaceCheck, parsePrice, marketplaceOf, buildQueries, searchCopiedPhotos };
