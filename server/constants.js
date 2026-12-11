// Google has no public API for third-party copyright removal requests —
// their tool is a web form. See the note in scanner.js for the full
// explanation. This lives in its own file so both scanner.js and
// excelReport.js can reference it without a circular require.
const GOOGLE_REMOVAL_TOOL_URL = 'https://reportcontent.google.com/forms/dmca_search';

// Major platforms have their own dedicated copyright/report forms — these
// are NOT automated (see the long comment in scanner.js for why), but each
// entry's URL gives the admin a direct link to the right form instead of
// having to go find it themselves.
const MAJOR_PLATFORM_REPORT_LINKS = {
  'youtube.com': 'https://www.youtube.com/copyright_complaint_form',
  'youtu.be': 'https://www.youtube.com/copyright_complaint_form',
  'ytimg.com': 'https://www.youtube.com/copyright_complaint_form',
  'googlevideo.com': 'https://www.youtube.com/copyright_complaint_form',
  'tiktok.com': 'https://www.tiktok.com/legal/report/copyright',
  'tiktokcdn.com': 'https://www.tiktok.com/legal/report/copyright',
  'tiktokv.com': 'https://www.tiktok.com/legal/report/copyright',
  'facebook.com': 'https://www.facebook.com/help/contact/634636770043106',
  'fb.com': 'https://www.facebook.com/help/contact/634636770043106',
  'fb.watch': 'https://www.facebook.com/help/contact/634636770043106',
  'fbcdn.net': 'https://www.facebook.com/help/contact/634636770043106',
  'instagram.com': 'https://help.instagram.com/contact/372592039493408',
  'instagr.am': 'https://help.instagram.com/contact/372592039493408',
  'cdninstagram.com': 'https://help.instagram.com/contact/372592039493408',
  'x.com': 'https://help.x.com/forms/dmca',
  'twitter.com': 'https://help.x.com/forms/dmca',
  // X/Twitter media + short-link domains (pbs.twimg.com for images,
  // video.twimg.com for videos, t.co for shortened links).
  'twimg.com': 'https://help.x.com/forms/dmca',
  't.co': 'https://help.x.com/forms/dmca',
  'reddit.com': 'https://www.reddit.com/report/copyright',
  // Reddit's media/short-link domains (i.redd.it, preview.redd.it, ...) —
  // images posted to Reddit live here, not on reddit.com, so without these
  // they were treated as ordinary sites and a notice went to Reddit's
  // hosting abuse address instead of using Reddit's own copyright form.
  'redd.it': 'https://www.reddit.com/report/copyright',
  'redditmedia.com': 'https://www.reddit.com/report/copyright',
  'redditstatic.com': 'https://www.reddit.com/report/copyright',
  'reddituploads.com': 'https://www.reddit.com/report/copyright',
  'pinterest.com': 'https://policy.pinterest.com/en/copyright-infringement-form',
  'pinimg.com': 'https://policy.pinterest.com/en/copyright-infringement-form',
  'tumblr.com': 'https://www.tumblr.com/dmca',
  'linkedin.com': 'https://www.linkedin.com/help/linkedin/ask/TSO-DMCA',
  'licdn.com': 'https://www.linkedin.com/help/linkedin/ask/TSO-DMCA',
  'snapchat.com': 'https://values.snap.com/en-US/report/copyright',
  'sc-cdn.net': 'https://values.snap.com/en-US/report/copyright',
  'threads.net': 'https://help.instagram.com/contact/372592039493408',
  // Bluesky, Discord, Twitch, Telegram and Vimeo: also never emailed
  // automatically; they go to manual review with the platform's own policy
  // page (the page explains how to send a copyright report).
  'bsky.app': 'https://bsky.social/about/support/copyright',
  'bsky.social': 'https://bsky.social/about/support/copyright',
  'bsky.network': 'https://bsky.social/about/support/copyright',
  'discord.com': 'https://support.discord.com/hc/articles/4410339349655',
  'discord.gg': 'https://support.discord.com/hc/articles/4410339349655',
  'discordapp.com': 'https://support.discord.com/hc/articles/4410339349655',
  'discordapp.net': 'https://support.discord.com/hc/articles/4410339349655',
  'twitch.tv': 'https://legal.twitch.com/legal/dmca-guidelines',
  'vimeo.com': 'https://vimeo.com/help/violations',
  // Telegram takes copyright reports by email (public channels only).
  't.me': 'mailto:dmca@telegram.org',
  'telegram.me': 'mailto:dmca@telegram.org',
  'telegram.org': 'mailto:dmca@telegram.org',
  'telegra.ph': 'mailto:dmca@telegram.org',
};

// More big platforms that must never get an automatic email. No reliable
// report form is known for these, so the digest shows "No known form" and
// you report them by hand on the platform.
const MAJOR_PLATFORMS_NO_FORM = [
  'dailymotion.com', 'flickr.com', 'imgur.com', 'medium.com', 'quora.com',
  'whatsapp.com', 'wa.me', 'vk.com', 'ok.ru', 'weibo.com', 'mastodon.social',
  'substack.com', 'patreon.com', 'onlyfans.com', 'fansly.com',
];

const MAJOR_PLATFORM_DOMAINS = [...Object.keys(MAJOR_PLATFORM_REPORT_LINKS), ...MAJOR_PLATFORMS_NO_FORM];

// Checks whether a URL belongs to one of the major platforms above —
// matches the exact domain or any subdomain of it (e.g. m.youtube.com).
function isMajorPlatform(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return MAJOR_PLATFORM_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

// Returns the specific reporting form URL for a major-platform leak, or
// null if the URL isn't one of the platforms above.
function getMajorPlatformReportLink(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    const match = MAJOR_PLATFORM_DOMAINS.find((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
    return match ? (MAJOR_PLATFORM_REPORT_LINKS[match] || null) : null;
  } catch {
    return null;
  }
}

// The page URL to give Google's removal form for a leak. Google delists
// PAGES from its search results. Image-search leaks are stored by image
// file URL, but their snippet begins with the page that hosts the image, so
// use that when present.
function googleDelistUrl(leak) {
  const isHttp = (u) => /^https?:\/\//i.test(u || '');
  if (leak.source === 'serper_image') {
    const first = String(leak.snippet || '').trim().split(/\s+/)[0];
    if (isHttp(first)) return first;
  }
  return isHttp(leak.url) ? leak.url : null;
}

// Sites that belong to the same company. If a client's original link is on
// ANY domain in a family, every domain in that family (and its subdomains)
// counts as the client's own content and is never reported — e.g. a client
// with a pornhub.com model page is also covered on phncdn.com (media) and
// the pornhub.org / pornhub.net mirrors. Only domains confidently known to
// be the company's own go here; add more through OWN_DOMAIN_FAMILIES_EXTRA
// in Render (JSON, e.g. [["example.com","examplecdn.com"]]).
const OWN_DOMAIN_FAMILIES = [
  ['pornhub.com', 'pornhub.org', 'pornhub.net', 'phncdn.com', 'modelhub.com'],
  ['chaturbate.com', 'highwebmedia.com'],
];

function getOwnDomainFamilies() {
  let extra = [];
  try {
    const parsed = JSON.parse(process.env.OWN_DOMAIN_FAMILIES_EXTRA || '[]');
    if (Array.isArray(parsed)) extra = parsed.filter(Array.isArray);
  } catch {
    // Bad JSON in the env var — ignore it rather than break scanning.
  }
  return [...OWN_DOMAIN_FAMILIES, ...extra];
}

const GOOGLE_DMCA_FORM_URL = 'https://reportcontent.google.com/forms/dmca_search';

/**
 * Relevance check: does this search result actually mention the client's
 * alias? Google returns pages that match only PART of a query (e.g. just
 * "asmr" or just "leaked"), so without this every unrelated creator's page
 * became a "leak" — and then received a DMCA notice. Comparison ignores
 * case, spaces, punctuation and accents, so alias "jaxi asmr" matches a
 * title "Jaxi ASMR", a URL ".../jaxi-asmr/..." or a snippet "jaxiasmr".
 * The full alias must appear — a match on only one word is not enough.
 */
function normalizeForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function matchesAlias(alias, ...fields) {
  const needle = normalizeForMatch(alias);
  if (!needle) return false;
  // Each field on its own: joining them first would let the end of one field
  // and the start of the next combine into a false match ("...jaxi" + "asmr...").
  return fields.some((f) => normalizeForMatch(f).includes(needle));
}

// ---- Profile pages on big platforms ----
// A profile page (x.com/name, instagram.com/name, reddit.com/user/name, ...)
// shows whatever that account posted lately, so Google often titles it with
// a post that merely mentions the client ("... @kitsykat ..."). That is not
// a leak. Such a page is kept only when the account's own username contains
// one of the client's names (a fake or impersonation account) or one of the
// client's photos matched. Individual posts are not affected.
const PROFILE_RULES = [
  // [domain, function(pathSegments, url) -> handle or null]
  [['x.com', 'twitter.com'], (p) => (p.length >= 1 && p.length <= 2 && !['i', 'search', 'hashtag', 'home', 'explore', 'intent', 'share', 'settings', 'messages', 'notifications'].includes(p[0].toLowerCase()) && (p.length === 1 || ['media', 'with_replies', 'likes', 'highlights', 'photo', 'header_photo'].includes(p[1].toLowerCase())) ? p[0] : null)],
  [['instagram.com', 'threads.net'], (p) => (p.length >= 1 && p.length <= 2 && !['p', 'reel', 'reels', 'tv', 'explore', 'stories', 'accounts', 'post', 't'].includes(p[0].toLowerCase()) && (p.length === 1 || ['reels', 'tagged', 'replies', 'media'].includes(p[1].toLowerCase())) ? p[0].replace(/^@/, '') : null)],
  [['tiktok.com'], (p) => (p.length === 1 && p[0].startsWith('@') ? p[0].slice(1) : null)],
  [['reddit.com'], (p) => (p.length >= 2 && ['user', 'u'].includes(p[0].toLowerCase()) && !p.includes('comments') ? p[1] : null)],
  [['youtube.com'], (p) => (p.length >= 1 && p[0].startsWith('@') ? p[0].slice(1) : p.length >= 2 && ['c', 'channel', 'user'].includes(p[0].toLowerCase()) && (p.length === 2 || ['videos', 'shorts', 'featured', 'streams'].includes(p[2].toLowerCase())) ? p[1] : null)],
  [['facebook.com'], (p, u) => (p.length === 1 && p[0].toLowerCase() === 'profile.php' ? (u.searchParams.get('id') || '') : p.length === 1 && !/\.php$/i.test(p[0]) && !['watch', 'groups', 'events', 'marketplace', 'share', 'reel', 'photo', 'stories', 'gaming'].includes(p[0].toLowerCase()) ? p[0] : null)],
  [['pinterest.com'], (p) => (p.length === 1 && !['pin', 'search', 'ideas'].includes(p[0].toLowerCase()) ? p[0] : null)],
  [['tumblr.com'], (p, u) => (u.hostname.replace(/^www\./, '') !== 'tumblr.com' ? (p.length === 0 ? u.hostname.split('.')[0] : null) : p.length === 1 && !['tagged', 'search', 'explore', 'dashboard'].includes(p[0].toLowerCase()) ? p[0] : null)],
  [['snapchat.com'], (p) => (p.length === 2 && p[0].toLowerCase() === 'add' ? p[1] : null)],
  [['linkedin.com'], (p) => (p.length === 2 && p[0].toLowerCase() === 'in' ? p[1] : null)],
];

// The account name if the URL is a big platform's profile page, else null.
function profileHandle(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|mobile|old)\./, '').toLowerCase();
  const segments = u.pathname.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  for (const [domains, rule] of PROFILE_RULES) {
    if (domains.some((d) => host === d || host.endsWith(`.${d}`))) {
      const handle = rule(segments, u);
      return handle === null || handle === undefined ? null : String(handle);
    }
  }
  return null;
}

// True for a big-platform profile page that should NOT be reported: the
// username doesn't contain any of the client's names and no photo matched.
function isUnverifiedProfilePage(url, aliases, fingerprintDistance = null) {
  const handle = profileHandle(url);
  if (handle === null) return false;
  if (fingerprintDistance !== null && fingerprintDistance !== undefined) return false;
  return !(aliases || []).filter(Boolean).some((a) => matchesAlias(a, handle));
}

// ---- Local time for the daily emails ----
// Client reports and the admin's daily email go out at a fixed local time
// (REPORT_HOUR in REPORT_TIMEZONE, default 9:00 Pakistan time), not at
// whatever time a scan happened to finish.
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || 'Asia/Karachi';
const REPORT_HOUR = Number(process.env.REPORT_HOUR ?? 9);

// { day: whole days since 1970 in that zone, hour: 0-23 }
function localTime(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: REPORT_TIMEZONE, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(date)).map((p) => [p.type, p.value]));
  return {
    day: Math.floor(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86400000),
    hour: Number(parts.hour),
  };
}

function formatLocalTime(date) {
  if (!date) return 'never';
  return new Date(date).toLocaleString('en-GB', {
    timeZone: REPORT_TIMEZONE, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

// ---- One-click actions in the admin digest email ----
// Each "Not a leak" / "Approve" link carries a signature made with
// ADMIN_SECRET_KEY, so the link works for that one leak and action only and
// the admin key itself never appears in an email.
const LEAK_ACTIONS = ['dismiss', 'approve'];

function leakActionToken(id, action) {
  const secret = process.env.ADMIN_SECRET_KEY || '';
  return require('crypto').createHmac('sha256', secret).update(`leak-action:${action}:${id}`).digest('hex').slice(0, 32);
}

function leakActionUrl(id, action) {
  const base = (process.env.API_PUBLIC_URL || 'https://api.sentryvo.com').replace(/\/$/, '');
  return `${base}/api/leak-action?id=${id}&a=${action}&t=${leakActionToken(id, action)}`;
}

// ---- Customer types (what the customer protects) ----
// Chosen at signup and stored in users.customer_type. Decides the example
// text shown to the customer and (product scanning) which search phrases
// are used. Accounts created before this existed have no type (NULL) and
// keep the original name-based scanning until they are ended.
// searchTerms: product scanning runs one web search per term for each name
// or product title ("<title> free download", ...). imageTerms: the same
// for Google Images.
const CUSTOMER_TYPES = {
  course_ebook: {
    label: 'Courses or ebooks', productsExample: 'Photo Editing Masterclass, Lightroom Basics Ebook', namesExample: 'YourBrand, yourusername',
    searchTerms: ['free download', 'pdf', 'telegram', 'torrent'], imageTerms: ['free download'],
  },
  photo_art: {
    label: 'Photography or art', productsExample: 'Northern Lights Series, Wedding Preset Pack', namesExample: 'YourStudio, yourusername',
    searchTerms: ['free download', 'telegram', 'torrent', 'wallpaper'], imageTerms: ['free download', 'wallpaper'],
  },
  other_digital: {
    label: 'Other digital products (templates, presets, software)', productsExample: 'Lightroom Preset Pack, Notion Planner Template', namesExample: 'YourBrand, yourusername',
    searchTerms: ['free download', 'telegram', 'torrent', 'crack'], imageTerms: ['free download'],
  },
  // Brands and online stores (physical or digital). The scanner looks for
  // copies of their product photos and listings; fake accounts and
  // counterfeits are reported by the team (plans.js managedReports).
  brand_store: {
    label: 'Brand or online store', productsExample: 'Linen Tote Bag, Vitamin C Serum', namesExample: 'YourBrand, yourstore',
    searchTerms: ['free download', 'telegram', 'torrent'], imageTerms: ['free download'],
  },
};

function cleanCustomerType(value) {
  const key = String(value || '').trim();
  return Object.prototype.hasOwnProperty.call(CUSTOMER_TYPES, key) ? key : null;
}

function customerTypeLabel(value) {
  return CUSTOMER_TYPES[value]?.label || 'Not set';
}

// Where the customer sells (stored in users.platforms, for reference only).
const SELLING_PLATFORMS = ['Gumroad', 'Teachable', 'Kajabi', 'Udemy', 'Payhip', 'Etsy', 'Patreon', 'YouTube', 'Own website', 'Shopify', 'Amazon', 'eBay'];

// Up to 12 short platform names from the signup form (known ones or "Other").
function cleanSellingPlatforms(list) {
  const items = (Array.isArray(list) ? list : String(list || '').split(','))
    .map((p) => String(p || '').replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N} .&'+-]/gu, '').trim().slice(0, 40))
    .filter(Boolean);
  return [...new Set(items)].slice(0, 12);
}

// ---- Ownership proof: the customer's official pages ----
// Sales page, course platform, shop, portfolio... These are the customer's
// own-content list (never reported as leaks) and their proof of ownership in
// notices. Never the leaked link. Accepts a list or newline/comma text;
// returns the clean http(s) links and the entries that were not web
// addresses, so the form can say which one is wrong.
const MAX_OFFICIAL_LINKS = 20;
function cleanOfficialLinks(input) {
  const raw = (Array.isArray(input) ? input : String(input || '').split(/[\n,]/)).map((l) => String(l || '').trim()).filter(Boolean);
  const links = [], invalid = [];
  for (const typed of raw) {
    const item = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
    let u;
    try { u = new URL(item); } catch { invalid.push(typed); continue; }
    if (!['http:', 'https:'].includes(u.protocol) || !/\.[a-z]{2,}$/i.test(u.hostname) || item.length > 500) { invalid.push(typed); continue; }
    if (!links.includes(u.href)) links.push(u.href);
  }
  return { links: links.slice(0, MAX_OFFICIAL_LINKS), invalid };
}

// ---- Google removal tracking: what the customer is shown ----
// Never claims a page is out of Google unless the 7-day check found that.
function googleStatusLabel(leak) {
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  if (leak.google_index_status === 'not_in_google' && leak.google_checked_at) return `Not in Google (checked ${day(leak.google_checked_at)})`;
  if (leak.google_index_status === 'in_google' && leak.google_checked_at) return `Still in Google (checked ${day(leak.google_checked_at)})`;
  if (leak.google_last_requested_at) return `Google removal requested (${day(leak.google_last_requested_at)})`;
  return '';
}

// ---- Honest per-link label (dashboard, emails) ----
// Says what actually happened to a link; "Removed" only after the strict
// check (404/410/dead domain) confirmed it.
const LEVEL_NAMES = { site: 'the site', host: 'the hosting provider', cdn: 'the CDN', registrar: 'the domain registrar' };
function leakProgressLabel(leak) {
  const n = Number(leak.report_count) || 0;
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  if (leak.status === 'removed') return `Removed (page gone${leak.removed_at ? `, checked ${day(leak.removed_at)}` : ''})`;
  if (leak.status === 'manual_review') return 'Still online: needs a report on the platform';
  if (n > 0) return `Still online after ${n} report${n === 1 ? '' : 's'}${leak.escalation_level ? ` (last sent to ${LEVEL_NAMES[leak.escalation_level] || leak.escalation_level})` : ''}`;
  return 'Found, report pending';
}

module.exports = {
  leakProgressLabel,
  googleStatusLabel,
  cleanOfficialLinks,
  CUSTOMER_TYPES,
  cleanCustomerType,
  customerTypeLabel,
  SELLING_PLATFORMS,
  cleanSellingPlatforms,
  REPORT_TIMEZONE,
  REPORT_HOUR,
  localTime,
  formatLocalTime,
  LEAK_ACTIONS,
  leakActionToken,
  leakActionUrl,
  matchesAlias,
  normalizeForMatch,
  profileHandle,
  isUnverifiedProfilePage,
  getOwnDomainFamilies,
  googleDelistUrl,
  GOOGLE_DMCA_FORM_URL,
  GOOGLE_REMOVAL_TOOL_URL,
  MAJOR_PLATFORM_DOMAINS,
  MAJOR_PLATFORM_REPORT_LINKS,
  isMajorPlatform,
  getMajorPlatformReportLink,
};
