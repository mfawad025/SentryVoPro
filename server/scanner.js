/**
 * Daily scan + takedown pipeline for one user.
 *
 * Flow: search each of the user's aliases -> record new leaks -> attempt an
 * automatic best-effort takedown notice -> recheck previously-reported leaks
 * to see if they've come down -> return a summary for the email report.
 *
 * IMPORTANT CAVEATS (read before relying on this in production):
 * - "Automatic takedown" here means emailing a best-effort guessed abuse
 *   contact (abuse@<hostname>) with a templated DMCA notice. Many hosts
 *   don't use that address, require a web form instead, or need a human to
 *   review evidence first. Treat the "reported" status as "a notice was
 *   attempted," not "guaranteed delivered to the right recipient" — the
 *   WardMark case-file review process (or your own manual review) is still
 *   the reliable path for anything that matters.
 * - "Removed" detection here is a simple HTTP status recheck. A host can
 *   return 200 while still showing the content in some other way (behind a
 *   login wall, cached, etc.), so treat this as a signal, not certainty.
 */
require('dotenv').config();
const fetch = require('node-fetch');
const nodemailer = require('nodemailer');
const { searchGoogle, searchGoogleImages, searchGoogleLens } = require('./googleSearch');
const db = require('./db');
const fingerprint = require('./fingerprint');
const { sendDailyReportEmail } = require('./emailReport');
const { lookupHostingAndAbuseContacts, findSiteContactEmail, extractMediaLinksFromPage } = require('./hostLookup');
const { GOOGLE_REMOVAL_TOOL_URL, isMajorPlatform, getOwnDomainFamilies, matchesAlias, isUnverifiedProfilePage, CUSTOMER_TYPES, googleDelistUrl } = require('./constants');

// Google does not offer a public API for third parties to submit copyright
// removal requests — their "Remove content from Google" tool is a web form
// (https://reportcontent.google.com), typically requiring the reporter to
// fill it in directly, sometimes per-URL. Automating actual submission
// would mean scripting a login-gated web form, which is fragile and against
// Google's terms of service — so this is NOT automated. Instead, every
// report includes a ready reference link so submitting manually takes
// seconds instead of research time.

// Fixed leak-related terms searched alongside every alias. Kept deliberately
// short (2 terms) — combined with up to 2 platform-specific queries below,
// that's 3-4 total queries per alias, each going deeper (see num in
// googleSearch.js) rather than running many shallow query variations.
const LEAK_TERMS = ['leaked', 'nude'];

// Caps how many of the client's own platforms get their own query, so the
// total per alias never exceeds LEAK_TERMS.length + MAX_PLATFORM_QUERIES.
const MAX_PLATFORM_QUERIES = 2;

// Telegram channels/posts indexed by Google live under t.me.
const TELEGRAM_SITE = 't.me';

// Known leak sites are searched in groups of this many domains per query
// (one OR-query per group), and only LEAK_SITE_GROUPS_PER_SCAN groups run per
// scan, rotating daily so the whole list is covered over a few days without
// multiplying Serper cost. Raise the env var for more coverage per day.
const LEAK_SITES_PER_QUERY = 8;
const MAX_LEAK_SITES = 64;
const LEAK_SITE_GROUPS_PER_SCAN = Math.max(0, Number(process.env.LEAK_SITE_GROUPS_PER_SCAN ?? 2));

let leakSiteCache = { at: 0, groups: [] };

/**
 * The leak sites to target, as arrays of domains: those that have produced
 * the most leaks across all clients first, then every site in the verified
 * contact list. Cached for an hour — it is the same for every client.
 */
async function getLeakSiteGroups() {
  if (Date.now() - leakSiteCache.at < 60 * 60 * 1000) return leakSiteCache.groups;
  let domains = [];
  try {
    domains = await db.getLeakSiteDomains(MAX_LEAK_SITES * 2);
  } catch (err) {
    console.warn('Could not load leak-site list:', err.message);
  }
  const valid = domains
    .filter((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))
    .filter((d) => !isMajorPlatform(`https://${d}`))
    .slice(0, MAX_LEAK_SITES);
  const groups = [];
  for (let i = 0; i < valid.length; i += LEAK_SITES_PER_QUERY) groups.push(valid.slice(i, i + LEAK_SITES_PER_QUERY));
  leakSiteCache = { at: Date.now(), groups };
  return groups;
}

// Today's slice of the rotating leak-site groups.
function pickSiteGroupsForToday(siteGroups) {
  if (!siteGroups.length || !LEAK_SITE_GROUPS_PER_SCAN) return [];
  const count = Math.min(LEAK_SITE_GROUPS_PER_SCAN, siteGroups.length);
  const dayIndex = Math.floor(Date.now() / 86400000);
  const start = (dayIndex * count) % siteGroups.length;
  return Array.from({ length: count }, (_, i) => siteGroups[(start + i) % siteGroups.length]);
}

function buildTextQueries(alias, platforms, siteGroups = []) {
  const queries = LEAK_TERMS.map((term) => `"${alias}" ${term}`);
  // Only the platform(s) this specific client actually works on — e.g.
  // "kitsykat onlyfans" if she's on OnlyFans, skipped entirely if she isn't
  // on any listed platform. Capped at 2 so a client with many platforms
  // doesn't blow past the query target.
  platforms.slice(0, MAX_PLATFORM_QUERIES).forEach((platform) => {
    queries.push(`"${alias}" ${platform}`);
  });
  // Telegram.
  queries.push(`"${alias}" site:${TELEGRAM_SITE}`);
  // Known leak sites (today's rotating slice).
  for (const group of pickSiteGroupsForToday(siteGroups)) {
    queries.push(`"${alias}" (${group.map((d) => `site:${d}`).join(' OR ')})`);
  }
  return queries;
}

// ---- Product-based scanning (customers with a customer type) ----
// Customers who chose what they protect (courses, photography, other digital
// products) are searched by product title, brand and username with their
// type's terms: "<title> free download", "<title> pdf", "<title> telegram",
// "<title> torrent", ... (constants.js CUSTOMER_TYPES). Results are verified
// the same way as before: the title in the page address or title, or a photo
// fingerprint match. Accounts without a type (created before this) keep the
// name-based queries above.
function buildProductQueries(title, customerType) {
  return (CUSTOMER_TYPES[customerType]?.searchTerms || []).map((term) => `"${title}" ${term}`);
}

function queriesForUser(user, alias, platforms, siteGroups) {
  return CUSTOMER_TYPES[user.customer_type] ? buildProductQueries(alias, user.customer_type) : buildTextQueries(alias, platforms, siteGroups);
}

function imageQueriesForUser(user, alias) {
  const type = CUSTOMER_TYPES[user.customer_type];
  return type ? type.imageTerms.map((term) => `"${alias}" ${term}`) : buildImageQueries(alias);
}

// ---- Search-result pages and join links ----
// A site's own search page ("/search/jaxi-asmr/", "?s=jaxi+asmr") is only a
// list. We never report the list itself; instead we open it and take the
// individual items whose title or address names the client. "/join/" style
// links are signup/promo pages, not content, and are skipped.
const MAX_SEARCH_EXPANSIONS_PER_SCAN = 15;
const MAX_ITEMS_PER_SEARCH_PAGE = 25;

function isSearchPageUrl(url) {
  try {
    const u = new URL(url);
    if (/\/(search|tag|tags|category|categories|model|models|channel|channels)(\/|$)/i.test(u.pathname)) return true;
    return ['s', 'q', 'k', 'query', 'search', 'keyword', 'keywords'].some((p) => u.searchParams.has(p));
  } catch {
    return false;
  }
}

// A site's front page ("https://fapello.com/") holds no specific leaked
// content, so the free/prospect scan does not show it as a result.
function isHomePageUrl(url) {
  try {
    const u = new URL(url);
    return (u.pathname === '/' || u.pathname === '') && !u.search;
  } catch {
    return false;
  }
}

function isJoinPageUrl(url) {
  try {
    return /\/(join|signup|sign-up|register|subscribe|go|out|redirect)(\/|$)/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function sameSite(a, b) {
  try {
    const clean = (x) => new URL(x).hostname.replace(/^www\./, '').toLowerCase();
    const ha = clean(a), hb = clean(b);
    return ha === hb || ha.endsWith('.' + hb) || hb.endsWith('.' + ha);
  } catch {
    return false;
  }
}

// Image-fingerprint limits: at most this many images downloaded per client
// per scan (keeps scan time and bandwidth bounded), in small parallel batches.
const MAX_IMAGE_DOWNLOADS_PER_SCAN = 150;
const FINGERPRINT_BATCH = 5;
// Result pages (not images) opened per client per scan to look at their
// preview images — each costs one page download plus up to 3 image downloads.
const MAX_PAGE_CHECKS_PER_SCAN = 40;

// ---------- Scan schedule ----------
// The cron checks every hour; each client is scanned when their plan's
// interval has passed. Multiple Keywords/Accounts and agency plans scan
// every SCAN_INTERVAL_HOURS_MULTI hours, Single every
// SCAN_INTERVAL_HOURS_SINGLE. Every scan costs Serper credits, so raise
// these if credits run short.
const hoursFromEnv = (name, fallback) => Math.max(1, Number(process.env[name]) || fallback);
const SCAN_INTERVAL_HOURS_MULTI = hoursFromEnv('SCAN_INTERVAL_HOURS_MULTI', 6);
const SCAN_INTERVAL_HOURS_SINGLE = hoursFromEnv('SCAN_INTERVAL_HOURS_SINGLE', 24);
// A scan that starts a few minutes early is still due, so a client on a
// 6-hour plan isn't pushed to 7 hours by small timing differences.
const SCAN_DUE_GRACE_MS = 20 * 60 * 1000;

function scanIntervalHours(user) {
  return user.plan === 'single' ? SCAN_INTERVAL_HOURS_SINGLE : SCAN_INTERVAL_HOURS_MULTI;
}

function isScanDue(user, now = Date.now()) {
  if (!user.last_scan_at) return true;
  const last = new Date(user.last_scan_at).getTime();
  return now >= last + scanIntervalHours(user) * 60 * 60 * 1000 - SCAN_DUE_GRACE_MS;
}

// ---------- Reverse image search (Google Lens) ----------
// Once a day per client, a few of their own photos are searched with Google
// Lens. This finds re-uploads on pages that never mention their name. A
// result is kept only if it names an alias, or its picture matches the
// searched photo or one of the client's fingerprints (dHash, see
// fingerprint.js) — Lens also returns merely similar-looking pictures.
const LENS_IMAGES_PER_DAY = Math.max(0, Number(process.env.LENS_IMAGES_PER_DAY ?? 4));
// Lens returns pictures that merely LOOK alike, so its photo matches need
// to be closer than other searches' (FINGERPRINT_MAX_DISTANCE, default 5)
// and the compared picture must be big enough to hold real detail.
const LENS_MAX_DISTANCE = Math.max(0, Number(process.env.LENS_MAX_DISTANCE ?? 3));
const LENS_MIN_IMAGE_SIZE = 150;
const LENS_INTERVAL_MS = 20 * 60 * 60 * 1000;
const MAX_LENS_DOWNLOADS = 60;
const MAX_ORIGINAL_LINKS_FOR_IMAGES = 3;

async function pickLensImages(user, originalLinks) {
  const urls = [...(await db.getReferenceImages(user.id))];
  // Also use the preview images of the client's own official pages.
  for (const link of originalLinks.slice(0, MAX_ORIGINAL_LINKS_FOR_IMAGES)) {
    for (const img of await fingerprint.getPageImageUrls(link)) {
      if (!urls.includes(img)) urls.push(img);
    }
  }
  if (urls.length <= LENS_IMAGES_PER_DAY) return urls;
  // Rotate through the list a day at a time so every photo gets searched.
  const day = Math.floor(Date.now() / 86400000);
  const start = (day * LENS_IMAGES_PER_DAY) % urls.length;
  return Array.from({ length: LENS_IMAGES_PER_DAY }, (_, i) => urls[(start + i) % urls.length]);
}

async function runReverseImageSearch(user, aliases, originalLinks, fingerprints) {
  const out = { queries: 0, failed: 0, matches: 0, reasons: [] };
  if (!LENS_IMAGES_PER_DAY) return out;
  if (user.last_lens_at && Date.now() - new Date(user.last_lens_at).getTime() < LENS_INTERVAL_MS) return out;

  const images = await pickLensImages(user, originalLinks);
  if (!images.length) return out;

  let downloads = MAX_LENS_DOWNLOADS;
  const seen = new Set(); // the same page often matches several of the client's photos
  for (const imageUrl of images) {
    out.queries++;
    try {
      const refHash = await fingerprint.hashImageUrl(imageUrl);
      const compareTo = refHash ? [...fingerprints, refHash.hash, refHash.flippedHash] : fingerprints;
      const results = await searchGoogleLens(imageUrl);

      const fresh = [];
      for (const r of results) {
        if (seen.has(r.url)) continue;
        seen.add(r.url);
        if (isOwnContent(r.url, originalLinks) || isJoinPageUrl(r.url) || isSearchPageUrl(r.url)) continue;
        if (await db.leakExists(user.id, r.url)) continue;
        fresh.push(r);
      }

      for (let i = 0; i < fresh.length; i += FINGERPRINT_BATCH) {
        const batch = fresh.slice(i, i + FINGERPRINT_BATCH);
        const hashes = await Promise.all(batch.map(async (r) => {
          if (!compareTo.length || !(r.image || r.thumbnail) || downloads <= 0) return null;
          downloads--;
          // The full-size picture when Lens gives one; small previews only
          // count if they are at least LENS_MIN_IMAGE_SIZE pixels.
          return (r.image && await fingerprint.hashImageUrl(r.image, { minSize: LENS_MIN_IMAGE_SIZE }))
            || (r.thumbnail && await fingerprint.hashImageUrl(r.thumbnail, { minSize: LENS_MIN_IMAGE_SIZE }));
        }));
        for (let j = 0; j < batch.length; j++) {
          const r = batch[j];
          const alias = aliases.find((a) => matchesAlias(a, r.url, r.title));
          const distance = fingerprint.bestMatch(hashes[j], compareTo, LENS_MAX_DISTANCE);
          if (!alias && distance === null) continue;
          if (isUnverifiedProfilePage(r.url, aliases, distance)) continue;
          if (distance !== null) out.matches++;
          await db.insertLeak({
            userId: user.id,
            url: r.url,
            title: distance !== null ? `[Verified match] ${r.title || r.url}` : r.title,
            source: 'serper_lens',
            matchedAlias: alias || aliases[0] || null,
            snippet: r.snippet,
            fingerprintDistance: distance,
          });
        }
      }
    } catch (err) {
      out.failed++;
      out.reasons.push(err.message);
      console.warn(`Reverse image search failed for ${user.email}:`, err.message);
    }
  }
  await db.markLensRun(user.id);
  return out;
}

// Google Images gets the same leak terms as the web search ("kitsykat
// leaked", "kitsykat nude"), so pictures are found for every term, not
// just one "leaked photos" phrase.
function buildImageQueries(alias) {
  return LEAK_TERMS.map((term) => `"${alias}" ${term}`);
}

function guessAbuseEmail(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    return `abuse@${hostname}`;
  } catch {
    return null;
  }
}

/**
 * Checks whether a search result is actually the creator's OWN official
 * content — never something to flag as a leak or takedown target.
 *
 * A creator often posts on multiple official platforms (their own OnlyFans,
 * Fansly, a personal site, etc.), submitted at signup as "original content
 * links" specifically as proof of ownership. Without this check, a daily
 * scan would eventually find and re-flag those same official pages as
 * "leaks" and even attempt to send a DMCA takedown notice against the
 * creator's own legitimate account — which would be both wrong and
 * embarrassing. This matches two ways, deliberately broad:
 *   1. Exact URL match against a submitted original link
 *   2. Same hostname as a submitted original link, or any subdomain of it
 *      (covers the same site showing up with a different path, tracking
 *      params, http vs https, www vs non-www, or media/CDN subdomains)
 */
function isOwnContent(resultUrl, originalLinks) {
  let resultHost;
  try {
    resultHost = new URL(resultUrl).hostname.replace(/^www\./, '');
  } catch {
    return false;
  }

  const families = getOwnDomainFamilies();
  const host = resultHost.toLowerCase();
  const covers = (own) => host === own || host.endsWith('.' + own);

  for (const ownUrl of originalLinks) {
    if (ownUrl === resultUrl) return true;
    try {
      const ownHost = new URL(ownUrl).hostname.replace(/^www\./, '').toLowerCase();
      // Same host, or any SUBDOMAIN of it (own onlyfans.com/x also covers
      // cdn.onlyfans.com, public.onlyfans.com ...). One-way on purpose: an
      // own link on creator.blogspot.com must not cover all of blogspot.com.
      if (ownHost && covers(ownHost)) return true;
      // Same company, other domains (pornhub.com -> phncdn.com, ...).
      for (const family of families) {
        if (family.some((d) => ownHost === d || ownHost.endsWith('.' + d)) && family.some(covers)) return true;
      }
    } catch {
      // Not a parseable URL — skip host comparison for this entry
    }
  }
  return false;
}

function getMailer() {
  if (!process.env.SMTP_HOST || process.env.SMTP_HOST === 'smtp.yourprovider.com') return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

/**
 * Attempts an automated takedown notice — but ONLY for independent/generic
 * sites (fapello-style leak aggregators, small tube sites, random hosts).
 *
 * Major platforms (YouTube, TikTok, Facebook, Instagram, X, Reddit,
 * Pinterest, etc.) are deliberately EXCLUDED from this automated path.
 * Two real reasons, not just caution:
 *   1. Emailing their hosting provider accomplishes nothing — the hosting
 *      company (e.g. Google for YouTube) has no ability to act on a
 *      generic infrastructure abuse mailbox; these platforms require using
 *      their own dedicated in-house copyright/report forms instead.
 *   2. Actually automating submission through those forms would mean
 *      scripting a login-gated, anti-bot-protected web form — fragile,
 *      likely to break constantly, and a real risk of violating those
 *      platforms' terms of service around automated access.
 * Instead, major-platform leaks are marked 'manual_review' and surface in
 * the Excel report with a direct link to that platform's actual reporting
 * form, so the admin can submit it by hand in seconds instead of hunting
 * for the right form.
 *
 * Finding a contact email for a generic site, in priority order:
 *   1. The manually-verified site_contact_emails table — human-confirmed
 *      working contacts, more trustworthy than anything below. Manage this
 *      list via the /api/admin/site-emails/* endpoints in index.js.
 *   2. An email published on the leak page's own HTML (dmca@/abuse@-style
 *      addresses preferred if present).
 *   3. RDAP-derived hosting/registrar abuse contact.
 *   4. A guessed abuse@<hostname> as a last resort.
 *
 * Returns { sent: boolean, reason?: string } instead of a plain boolean so
 * the caller can distinguish "skipped because major platform" from
 * "genuinely failed to find a contact."
 */
async function attemptTakedownNotice(leak, user, originalLinks) {
  if (isMajorPlatform(leak.url)) {
    return { sent: false, reason: 'major_platform' };
  }

  const mailer = getMailer();
  if (!mailer) return { sent: false, reason: 'no_mailer' };

  let hostingOrg = null;
  let targetEmails = [];

  // Step 1: manually-verified list — checked first, most trustworthy.
  try {
    const hostname = new URL(leak.url).hostname.replace(/^www\./, '').toLowerCase();
    const verified = await db.getSiteContactEmail(hostname);
    if (verified) targetEmails = [verified.email];
  } catch {
    // Unparseable URL — fall through to the other steps, which will also
    // fail gracefully and ultimately return no_contact_found below.
  }

  // Step 2: an email published on the leak page itself.
  if (!targetEmails.length) {
    const siteContactEmail = await findSiteContactEmail(leak.url);
    if (siteContactEmail) targetEmails = [siteContactEmail];
  }

  // Step 3: RDAP-derived hosting/registrar contact (also used for the
  // "hosting provider" display field regardless of whether it supplies
  // an email — steps 1 and 2 above may already have one).
  try {
    const lookup = await lookupHostingAndAbuseContacts(leak.url);
    hostingOrg = lookup.hostingOrg || lookup.registrarOrg;
    if (!targetEmails.length) targetEmails = lookup.abuseEmails;
  } catch (err) {
    console.warn(`RDAP lookup failed for ${leak.url}:`, err.message);
  }
  if (hostingOrg) await db.setLeakHostingProvider(leak.id, hostingOrg);

  // Safety net: if the resolved hosting provider or abuse contact turns out
  // to be one of the big platforms below, never email it — they only accept
  // copyright reports through their own forms, so route this to manual
  // review instead. (Domains are handled by isMajorPlatform; this catches
  // media/CDN hosts that resolve to the platform's own network.)
  const BIG_PLATFORM_ORG = /reddit|twitter|\bx corp|facebook|meta platforms|instagram|tiktok|bytedance|pinterest|snap inc|tumblr|linkedin|bluesky|discord|twitch|telegram|vimeo/i;
  const BIG_PLATFORM_EMAIL = /@([a-z0-9-]+\.)*(reddit|redditinc|twitter|x|fb|facebook|meta|instagram|tiktok|bytedance|pinterest|snap|tumblr|linkedin|bsky|discord|twitch|telegram|vimeo)\.(com|app|social|org|tv|me)$/i;
  if (BIG_PLATFORM_ORG.test(hostingOrg || '') || targetEmails.some((e) => BIG_PLATFORM_EMAIL.test(e))) {
    return { sent: false, reason: 'major_platform' };
  }

  // Step 4: guessed fallback.
  if (!targetEmails.length) {
    const guessed = guessAbuseEmail(leak.url);
    if (guessed) targetEmails = [guessed];
  }
  if (!targetEmails.length) return { sent: false, reason: 'no_contact_found' };

  // Notice content follows the standard DMCA §512(c)(3) required elements:
  // (1) identification of the copyrighted work, (2) identification of the
  // infringing material with its exact URL, (3) contact information for the
  // person submitting the notice, (4) a good-faith-belief statement, (5) an
  // accuracy/authority statement made under penalty of perjury, and (6) a
  // signature. The notice is filed by SentryVo as the rights holder's
  // authorized agent — see DMCA_AGENT_* in .env for the filer's real name,
  // address, and email used below, which the agent (not each individual
  // creator) is legally responsible for keeping accurate.
  const agentName = process.env.DMCA_AGENT_NAME || '[DMCA_AGENT_NAME not set]';
  const agentAddress = process.env.DMCA_AGENT_ADDRESS || '[DMCA_AGENT_ADDRESS not set]';
  const agentEmail = process.env.DMCA_AGENT_EMAIL || process.env.REPORT_FROM_EMAIL;

  const originalWorkLine = originalLinks?.length
    ? `The copyrighted work at issue is original content created by ${user.name}. Representative example(s) of the original, authorized work can be found at:\n${originalLinks.join('\n')}`
    : `The copyrighted work at issue is original content created by ${user.name}.`;

  const followUp = (leak.report_count || 0) > 0;
  const subject = `${followUp ? 'Reminder: ' : ''}DMCA Takedown Notice — ${leak.url}`;
  const body = [
    `This is a formal DMCA takedown notice under 17 U.S.C. §512.`,
    ...(followUp ? [``, `This is a follow-up to our earlier notice(s). The content listed below is still accessible.`] : []),
    ``,
    `I am ${agentName}, submitting this notice as the authorized agent acting on behalf of the copyright owner, ${user.name}, regarding copyrighted content published without authorization at the following URL:`,
    leak.url,
    ``,
    originalWorkLine,
    ``,
    `I have a good faith belief that use of this material in the manner complained of is not authorized by the copyright owner, its agent, or the law.`,
    `I swear, under penalty of perjury, that the information in this notice is accurate and that I am authorized to act on behalf of the owner of the copyright that is allegedly infringed.`,
    ``,
    `Please remove or disable access to this content as soon as possible.`,
    ``,
    `Contact information for the person submitting this notice:`,
    `Name: ${agentName}`,
    `Address: ${agentAddress}`,
    `Email: ${agentEmail}`,
    ``,
    `Electronically Signed: ${agentName}`,
    ``,
    `Reference: SentryVo case for ${user.email}`,
  ].join('\n');

  try {
    await mailer.sendMail({
      from: process.env.REPORT_FROM_EMAIL,
      to: targetEmails.join(', '),
      subject,
      text: body,
    });
    return { sent: true };
  } catch (err) {
    console.warn(`Takedown notice failed for ${leak.url}:`, err.message);
    return { sent: false, reason: 'send_failed' };
  }
}

/**
 * For a domain that's already in the manually-verified site_contact_emails
 * list: expands each leak found on that domain by checking its page for
 * OTHER image/video links sitting on the same page (see
 * extractMediaLinksFromPage in hostLookup.js — and its documented
 * JavaScript-rendering limitation), inserts any newly found ones as their
 * own leak records, then sends ONE consolidated notice covering every URL
 * found on this domain instead of a separate email per individual link.
 *
 * Returns the list of leak ids that were included, so the caller can mark
 * them all 'reported' together after a successful send.
 */
async function attemptConsolidatedTakedownNotice(domain, knownEmail, initialLeaks, user, originalLinks) {
  const mailer = getMailer();
  if (!mailer) return { sent: false, leakIds: [] };

  const allUrls = new Map(); // url -> leak id
  for (const leak of initialLeaks) {
    allUrls.set(leak.url, leak.id);
  }

  // Expand: check each already-found page for other media on the same page.
  for (const leak of initialLeaks) {
    try {
      const extraUrls = await extractMediaLinksFromPage(leak.url);
      for (const extraUrl of extraUrls) {
        if (allUrls.has(extraUrl)) continue; // already queued this run
        if (isOwnContent(extraUrl, originalLinks)) continue;
        // A page found for this client can list MANY creators' media (a
        // gallery index, a "related" feed). Only claim a media file if the
        // file's own address names the client (e.g. /kitsykat/...). Media
        // that names someone else, or no one, is left out of the notice.
        if (!matchesAlias(leak.matched_alias, extraUrl, '', '')) continue;
        const inserted = await db.insertLeak({
          userId: user.id,
          url: extraUrl,
          title: null,
          source: 'page_crawl',
          matchedAlias: leak.matched_alias,
        });
        // Skip anything already handled in a previous scan (reported,
        // removed, or flagged for manual review) — only include leaks
        // that are freshly found or still awaiting action, so this notice
        // never re-reports something already dealt with.
        if (inserted.status !== 'found') continue;
        allUrls.set(extraUrl, inserted.id);
      }
    } catch (err) {
      console.warn(`Page crawl failed for ${leak.url}:`, err.message);
    }
  }

  const agentName = process.env.DMCA_AGENT_NAME || '[DMCA_AGENT_NAME not set]';
  const agentAddress = process.env.DMCA_AGENT_ADDRESS || '[DMCA_AGENT_ADDRESS not set]';
  const agentEmail = process.env.DMCA_AGENT_EMAIL || process.env.REPORT_FROM_EMAIL;
  const urlList = Array.from(allUrls.keys());

  const originalWorkLine = originalLinks?.length
    ? `The copyrighted work at issue is original content created by ${user.name}. Representative example(s) of the original, authorized work can be found at:\n${originalLinks.join('\n')}`
    : `The copyrighted work at issue is original content created by ${user.name}.`;

  const followUp = leaksOnDomainHasReminder(initialLeaks);
  const subject = `${followUp ? 'Reminder: ' : ''}DMCA Takedown Notice — ${urlList.length} item(s) on ${domain}`;
  const body = [
    `This is a formal DMCA takedown notice under 17 U.S.C. §512.`,
    ...(followUp ? [``, `This is a follow-up to our earlier notice(s). The content listed below is still accessible.`] : []),
    ``,
    `I am ${agentName}, submitting this notice as the authorized agent acting on behalf of the copyright owner, ${user.name}, regarding copyrighted content published without authorization at the following URL(s) on ${domain}:`,
    ``,
    ...urlList.map((u) => `- ${u}`),
    ``,
    originalWorkLine,
    ``,
    `I have a good faith belief that use of this material in the manner complained of is not authorized by the copyright owner, its agent, or the law.`,
    `I swear, under penalty of perjury, that the information in this notice is accurate and that I am authorized to act on behalf of the owner of the copyright that is allegedly infringed.`,
    ``,
    `Please remove or disable access to this content as soon as possible.`,
    ``,
    `Contact information for the person submitting this notice:`,
    `Name: ${agentName}`,
    `Address: ${agentAddress}`,
    `Email: ${agentEmail}`,
    ``,
    `Electronically Signed: ${agentName}`,
    ``,
    `Reference: SentryVo case for ${user.email}`,
  ].join('\n');

  try {
    await mailer.sendMail({
      from: process.env.REPORT_FROM_EMAIL,
      to: knownEmail,
      subject,
      text: body,
    });
    return { sent: true, leakIds: Array.from(allUrls.values()) };
  } catch (err) {
    console.warn(`Consolidated takedown notice failed for ${domain}:`, err.message);
    return { sent: false, leakIds: [] };
  }
}

// Is the page really gone? Returns true ONLY when the site clearly says so:
// HTTP 404/410 on two tries a few seconds apart, or the domain no longer
// exists (DNS). Everything else (403 "blocked" pages from anti-bot
// protection, timeouts, connection resets, redirects to login or age-check
// pages) is "can't tell", so the link stays "DMCA Sent" instead of being
// wrongly shown as Removed while it is still online.
const CHECK_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
};

async function checkOnce(url) {
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', timeout: 15000, headers: CHECK_HEADERS });
    if (res.status === 404 || res.status === 410) return 'gone';
    return 'live-or-unknown';
  } catch (err) {
    return err && err.code === 'ENOTFOUND' ? 'gone' : 'live-or-unknown';
  }
}

async function recheckLeak(leak) {
  if ((await checkOnce(leak.url)) !== 'gone') return false;
  await new Promise((r) => setTimeout(r, 5000));
  return (await checkOnce(leak.url)) === 'gone';
}

function leaksOnDomainHasReminder(leaks) {
  return (leaks || []).some((l) => (l.report_count || 0) > 0);
}

// Weekly repeat. A link that was reported REREPORT_AFTER_DAYS (7) or more
// days ago and is still online gets a fresh notice (up to REREPORT_MAX notices
// per link, default 8), and is put back in the admin's Google delisting list.
// A link that is clearly gone is marked Removed instead.
const REREPORT_AFTER_DAYS = Number(process.env.REREPORT_AFTER_DAYS || 7);
const REREPORT_MAX = Number(process.env.REREPORT_MAX || 8);

async function requeueStaleReports(user) {
  let requeued = 0;
  for (const leak of await db.getStaleReportedLeaks(user.id, REREPORT_AFTER_DAYS, REREPORT_MAX)) {
    if (await recheckLeak(leak)) {
      await db.markLeakStatus(leak.id, 'removed');
    } else {
      await db.requeueLeak(leak.id);
      requeued++;
    }
  }
  return requeued;
}

// ---- Google removal tracking ----
// Whether Google still lists a page: one Serper search for "site:host/path".
// Returns 'in_google' or 'not_in_google', or null when the search failed, in
// which case nothing is claimed either way.
const GOOGLE_INDEX_CHECKS_PER_SCAN = Math.max(0, Number(process.env.GOOGLE_INDEX_CHECKS_PER_SCAN ?? 30));

function normalizePageUrl(url) {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, '').toLowerCase()}${decodeURIComponent(u.pathname).replace(/\/+$/, '')}${u.search}`.toLowerCase();
  } catch {
    return null;
  }
}

async function googleIndexStatus(pageUrl) {
  const target = normalizePageUrl(pageUrl);
  if (!target) return null;
  const u = new URL(pageUrl);
  try {
    const results = await searchGoogle(`site:${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`);
    return results.some((r) => normalizePageUrl(r.url) === target) ? 'in_google' : 'not_in_google';
  } catch (err) {
    console.warn('Google index check failed:', err.message);
    return null;
  }
}

async function requeueStaleGoogleLinks(user) {
  // Links put in the admin's digest a week ago but never requested from
  // Google: back in the list (as before).
  const again = [];
  for (const leak of await db.getStaleDigestLeaks(user.id, REREPORT_AFTER_DAYS)) {
    if (await recheckLeak(leak)) {
      if (leak.status === 'reported') await db.markLeakStatus(leak.id, 'removed');
    } else {
      again.push(leak.id);
    }
  }
  // Links whose removal was requested from Google a week ago: check whether
  // Google still lists the page. Still listed and still online: back in the
  // admin's Google list for another request. Not listed: nothing to do.
  for (const leak of await db.getGoogleCheckDue(user.id, REREPORT_AFTER_DAYS, GOOGLE_INDEX_CHECKS_PER_SCAN)) {
    const status = await googleIndexStatus(googleDelistUrl(leak) || leak.url);
    if (!status) continue; // try again on the next scan
    await db.setGoogleIndexStatus(leak.id, status);
    if (status === 'in_google' && leak.status !== 'removed' && !(await recheckLeak(leak))) again.push(leak.id);
  }
  await db.requeueForDigest(again);
  return again.length;
}

async function runDailyScanForUser(user) {
  const scanStart = new Date().toISOString();
  await db.markScanStarted(user.id);
  const aliases = await db.getAliasesForUser(user.id);
  const platforms = (user.platforms || '').split(',').map((p) => p.trim()).filter(Boolean);
  // The creator's own official links — never flag these as leaks, see isOwnContent().
  const originalLinks = await db.getOriginalLinksForUser(user.id);

  // Tracks queries that threw (Serper quota/rate-limit/network errors, etc.)
  // so a run with a lot of silent failures is visible in the summary
  // instead of just quietly returning fewer leaks than expected.
  let queriesRun = 0;
  let queriesFailed = 0;
  let irrelevantSkipped = 0;
  let fingerprintMatches = 0;
  const failureReasons = [];

  // Hashes of this client's original photos (see fingerprint.js). Empty
  // for clients who haven't had any uploaded — they just get the normal
  // alias-based scan.
  const fingerprints = await db.getFingerprintsForUser(user.id);
  let fingerprintBudget = MAX_IMAGE_DOWNLOADS_PER_SCAN;
  let pageCheckBudget = MAX_PAGE_CHECKS_PER_SCAN;
  let searchExpansionBudget = MAX_SEARCH_EXPANSIONS_PER_SCAN;
  const siteGroups = await getLeakSiteGroups();

  for (const alias of aliases) {
    // Text search: leak-site mentions, forum posts, social platform posts,
    // Telegram, and a rotating slice of known leak sites.
    for (const query of queriesForUser(user, alias, platforms, siteGroups)) {
      queriesRun++;
      try {
        const results = await searchGoogle(query);
        const rescueCandidates = [];

        for (const result of results) {
          if (isOwnContent(result.url, originalLinks)) continue;
          if (await db.leakExists(user.id, result.url)) continue;

          if (isJoinPageUrl(result.url)) {
            irrelevantSkipped++;
            continue;
          }

          if (isSearchPageUrl(result.url)) {
            // Don't report the list — open it and keep only its items that
            // name the client. The search page is recorded as dismissed so
            // it isn't re-opened on every scan.
            if (searchExpansionBudget > 0) {
              searchExpansionBudget--;
              const items = await fingerprint.fetchPageLinks(result.url);
              let kept = 0;
              for (const item of items) {
                if (kept >= MAX_ITEMS_PER_SEARCH_PAGE) break;
                if (!sameSite(item.url, result.url)) continue;
                if (isSearchPageUrl(item.url) || isJoinPageUrl(item.url)) continue;
                if (isOwnContent(item.url, originalLinks)) continue;
                if (!matchesAlias(alias, item.url, item.text)) continue;
                if (isUnverifiedProfilePage(item.url, aliases)) continue;
                if (await db.leakExists(user.id, item.url)) continue;
                await db.insertLeak({
                  userId: user.id,
                  url: item.url,
                  title: item.text.slice(0, 200),
                  source: 'search_expand',
                  matchedAlias: alias,
                  snippet: item.text.slice(0, 300),
                });
                kept++;
              }
              const listRow = await db.insertLeak({
                userId: user.id,
                url: result.url,
                title: result.title,
                source: 'serper_web',
                matchedAlias: alias,
                snippet: result.snippet,
              });
              await db.markLeakStatus(listRow.id, 'dismissed');
            }
            continue;
          }

          // Title or address only. Google's snippet often shows a page's menu,
          // tag cloud or "related" text, which can name the client on pages
          // that have nothing to do with them.
          if (matchesAlias(alias, result.url, result.title) && !isUnverifiedProfilePage(result.url, aliases)) {
            await db.insertLeak({
              userId: user.id,
              url: result.url,
              title: result.title,
              source: 'serper_web',
              matchedAlias: alias,
              snippet: result.snippet,
            });
          } else if (fingerprints.length) {
            rescueCandidates.push(result);
          } else {
            irrelevantSkipped++;
          }
        }

        // Rescue pass: a page that doesn't mention the alias in its text may
        // still be hosting the client's photos. Look at the page's own
        // preview images and keep it only if one matches a fingerprint.
        // Pages that were checked and didn't match are recorded as
        // 'dismissed' so later scans don't download them again.
        for (let i = 0; i < rescueCandidates.length && pageCheckBudget > 0; i += FINGERPRINT_BATCH) {
          const batch = rescueCandidates.slice(i, i + FINGERPRINT_BATCH).slice(0, pageCheckBudget);
          pageCheckBudget -= batch.length;
          const hashSets = await Promise.all(batch.map((r) => fingerprint.hashPageImages(r.url)));
          for (let j = 0; j < batch.length; j++) {
            const result = batch[j];
            let distance = null;
            for (const h of hashSets[j]) {
              const d = fingerprint.bestMatch(h, fingerprints);
              if (d !== null && (distance === null || d < distance)) distance = d;
            }
            if (distance !== null) {
              fingerprintMatches++;
              await db.insertLeak({
                userId: user.id,
                url: result.url,
                title: `[Verified match] ${result.title || result.url}`,
                source: 'serper_web',
                matchedAlias: alias,
                snippet: result.snippet,
                fingerprintDistance: distance,
              });
            } else {
              const row = await db.insertLeak({
                userId: user.id,
                url: result.url,
                title: result.title,
                source: 'serper_web',
                matchedAlias: alias,
                snippet: result.snippet,
              });
              await db.markLeakStatus(row.id, 'dismissed');
              irrelevantSkipped++;
            }
          }
        }
      } catch (err) {
        queriesFailed++;
        failureReasons.push(err.message);
        console.warn(`Text scan failed for alias "${alias}" (user ${user.email}):`, err.message);
      }
    }

    // Image search: reposted photos on Google Images
    for (const query of imageQueriesForUser(user, alias)) {
      queriesRun++;
      try {
        const results = await searchGoogleImages(query);

        // Drop the client's own pages and anything already saved first, so
        // no image is downloaded for a result we wouldn't keep anyway.
        const fresh = [];
        for (const result of results) {
          if (isOwnContent(result.url, originalLinks)) continue;
          if (await db.leakExists(user.id, result.url)) continue;
          fresh.push(result);
        }

        // Fingerprint check: compare each new image against the client's
        // original photos. A match is proof the image IS their content, so
        // it is kept even if the alias isn't in the page text.
        const distances = new Array(fresh.length).fill(null);
        if (fingerprints.length) {
          for (let i = 0; i < fresh.length && fingerprintBudget > 0; i += FINGERPRINT_BATCH) {
            const batch = fresh.slice(i, i + FINGERPRINT_BATCH);
            fingerprintBudget -= batch.length;
            const hashes = await Promise.all(
              batch.map((r) => fingerprint.hashImageUrl(r.thumbnail || r.url))
            );
            hashes.forEach((h, j) => {
              distances[i + j] = fingerprint.bestMatch(h, fingerprints);
            });
          }
        }

        for (let i = 0; i < fresh.length; i++) {
          const result = fresh[i];
          const distance = distances[i];
          // Google Images returns pictures from any page that merely mentions
          // the keyword somewhere, so a text hit says nothing about the
          // picture itself. When the client has fingerprints, only a photo
          // match counts. Without fingerprints, the alias must be in the
          // page title or URL (not just loose snippet text).
          const textMatch = fingerprints.length
            ? false
            : matchesAlias(alias, result.url, result.title, '') && !isUnverifiedProfilePage(result.url, aliases);
          if (!textMatch && distance === null) {
            irrelevantSkipped++;
            continue;
          }
          if (distance !== null) fingerprintMatches++;
          await db.insertLeak({
            userId: user.id,
            url: result.url,
            title: distance !== null ? `[Verified match] ${result.title || result.url}` : result.title,
            source: 'serper_image',
            matchedAlias: alias,
            snippet: result.snippet,
            fingerprintDistance: distance,
          });
        }
      } catch (err) {
        queriesFailed++;
        failureReasons.push(err.message);
        console.warn(`Image scan failed for alias "${alias}" (user ${user.email}):`, err.message);
      }
    }
  }

  // Reverse image search with the client's own photos (at most once a day).
  const lens = await runReverseImageSearch(user, aliases, originalLinks, fingerprints);
  queriesRun += lens.queries;
  queriesFailed += lens.failed;
  fingerprintMatches += lens.matches;
  failureReasons.push(...lens.reasons);

  // If a meaningful share of this user's queries errored out (Serper quota
  // exhausted, rate-limited, down, etc.), say so loudly in the logs — a scan
  // that silently loses most of its queries looks identical to "there's
  // just nothing out there" otherwise, which is misleading.
  if (queriesFailed > 0) {
    const uniqueReasons = [...new Set(failureReasons)].slice(0, 3);
    console.warn(
      `Scan for ${user.email}: ${queriesFailed}/${queriesRun} queries failed. ` +
      `Sample error(s): ${uniqueReasons.join(' | ')}`
    );
  }

  // Attempt takedown notices for anything newly found — grouped by domain
  // first, since a known site gets ONE consolidated notice covering
  // everything found there (see attemptConsolidatedTakedownNotice), rather
  // than one email per individual link. Major platforms are flagged for
  // manual review instead of any automated attempt (see the comment on
  // attemptTakedownNotice for why); unknown generic sites still go through
  // the original per-leak flow.
  // Re-check everything still waiting for a takedown against the same
  // relevance rule — this clears out unrelated results saved by older
  // scans (before the filter existed) so no notice is sent for them.
  // Same own-site rule for items already waiting in manual review, so the
  // admin digest never lists the client's own pages or their subdomains.
  // Big-platform links also get today's matching rules, so ones saved under
  // older, looser rules drop out.
  for (const leak of await db.getLeaksByStatus(user.id, 'manual_review')) {
    if (isOwnContent(leak.url, originalLinks) || failsMatchRules(leak, aliases)) {
      await db.markLeakStatus(leak.id, 'dismissed');
    }
  }
  // Weekly repeat of reports for links that are still online.
  try {
    const again = await requeueStaleReports(user);
    const google = await requeueStaleGoogleLinks(user);
    if (again || google) console.log(`Scan for ${user.email}: ${again} link(s) queued for a repeat notice, ${google} for Google again`);
  } catch (err) {
    console.warn(`Weekly repeat failed for ${user.email}:`, err.message);
  }
  const pendingLeaks = await db.getLeaksByStatus(user.id, 'found');
  const newlyFound = [];
  for (const leak of pendingLeaks) {
    if (isOwnContent(leak.url, originalLinks)) {
      // The client's own site/subdomain — never report it.
      await db.markLeakStatus(leak.id, 'dismissed');
    } else if (isJoinPageUrl(leak.url) || isSearchPageUrl(leak.url) || failsMatchRules(leak, aliases)) {
      await db.markLeakStatus(leak.id, 'dismissed');
      irrelevantSkipped++;
    } else if (leak.fingerprint_distance == null && leak.source !== 'serper_lens' && leak.matched_alias && !matchesAlias(leak.matched_alias, leak.url, leak.title)) {
      await db.markLeakStatus(leak.id, 'dismissed');
      irrelevantSkipped++;
    } else {
      newlyFound.push(leak);
    }
  }
  if (irrelevantSkipped > 0) {
    console.log(`Scan for ${user.email}: dismissed ${irrelevantSkipped} result(s) that did not mention the alias`);
  }

  const byDomain = new Map();
  for (const leak of newlyFound) {
    let domain;
    try {
      domain = new URL(leak.url).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      continue; // unparseable URL — nothing to group it under, skip
    }
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(leak);
  }

  for (const [domain, leaksOnDomain] of byDomain) {
    if (isMajorPlatform(leaksOnDomain[0].url)) {
      for (const leak of leaksOnDomain) {
        await db.markLeakStatus(leak.id, 'manual_review');
      }
      continue;
    }

    const knownEntry = await db.getSiteContactEmail(domain);
    if (knownEntry) {
      const result = await attemptConsolidatedTakedownNotice(domain, knownEntry.email, leaksOnDomain, user, originalLinks);
      if (result.sent) {
        for (const leakId of result.leakIds) {
          await db.markLeakStatus(leakId, 'reported');
        }
      }
      // If it failed to send, everything on this domain (including any
      // newly-crawled leaks already inserted) simply stays 'found' and
      // gets retried on the next scan.
      continue;
    }

    // Not a known site — fall back to the original per-leak flow (page
    // scrape / RDAP / guessed abuse address, one notice per URL).
    for (const leak of leaksOnDomain) {
      const result = await attemptTakedownNotice(leak, user, originalLinks);
      if (result.sent) {
        await db.markLeakStatus(leak.id, 'reported');
      } else if (result.reason === 'major_platform') {
        await db.markLeakStatus(leak.id, 'manual_review');
      }
      // Any other reason leaves the leak as 'found' for retry next scan.
    }
  }

  // Recheck previously-reported leaks for removal
  const reported = await db.getLeaksByStatus(user.id, 'reported');
  for (const leak of reported) {
    const removed = await recheckLeak(leak);
    if (removed) await db.markLeakStatus(leak.id, 'removed');
  }

  lastScanStats.set(user.id, {
    at: new Date().toISOString(), queriesRun, queriesFailed,
    lensFailed: lens.failed,
    reasons: [...new Set(failureReasons)].slice(0, 3),
  });

  const report = await sendReportIfDue(user, scanStart);
  return { user: user.email, ...report, queriesRun, queriesFailed, fingerprintMatches };
}

// Search totals of each client's latest scan, for the admin's daily email.
const lastScanStats = new Map();

// Scans run on the plan's interval (see isScanDue), but the EMAIL only goes
// out on the client's report cadence and at the fixed report hour (see
// db.isReportDue): daily for Multiple and admin-added clients, every 3 days
// for Single (report_frequency_days in db.js).
async function sendReportIfDue(user, fallbackSince = new Date().toISOString()) {
  if (!db.isReportDue(user)) return { reportSent: false };
  const sinceTimestamp = user.last_report_at || fallbackSince;
  const leaksSinceLastReport = await db.getLeaksFoundSince(user.id, sinceTimestamp);
  const summary = await db.getLeakSummary(user.id);

  await sendDailyReportEmail(user, leaksSinceLastReport, summary);
  await db.logReportSent(user.id, leaksSinceLastReport.length);
  await db.markReportSentNow(user.id);
  return { reportSent: true, newLeaks: leaksSinceLastReport.length, summary };
}

// ---------- Prospect scan (outreach, see outreach.js) + website free scan ----------
// For creators who are NOT clients: text search only (no photos), the same
// strict alias matching, and only high-confidence pages. Big platforms and
// link-in-bio / creator sites are left out (posts there are usually the
// creator's own promotion or fans talking). Results are only counted and
// summarised in an outreach email — never reported anywhere.
const PROSPECT_MAX_ALIASES = 3;
const PROSPECT_SKIP_HOSTS = ['onlyfans.com', 'fansly.com', 'linktr.ee', 'beacons.ai', 'allmylinks.com', 'carrd.co', 'linkin.bio',
  'manyvids.com', 'fancentro.com', 'chaturbate.com', 'patreon.com', 'instagram.com', 'tiktok.com', 'youtube.com', 'throne.com'];

async function scanProspect(aliases, ownLinks = []) {
  const siteGroups = await getLeakSiteGroups();
  const found = new Map();
  let queries = 0, failed = 0;
  for (const alias of aliases.slice(0, PROSPECT_MAX_ALIASES)) {
    // One alias's searches run side by side, so the website's free scan
    // (which uses this too) answers in a few seconds.
    const list = buildTextQueries(alias, [], siteGroups);
    queries += list.length;
    const answers = await Promise.all(list.map((query) => searchGoogle(query).catch((err) => {
      failed++;
      console.warn(`Prospect scan query failed ("${query}"):`, err.message);
      return [];
    })));
    for (const r of answers.flat()) {
      if (!r.url || found.has(r.url)) continue;
      let host;
      try { host = new URL(r.url).hostname.replace(/^www\./, '').toLowerCase(); } catch { continue; }
      if (PROSPECT_SKIP_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) continue;
      // Telegram stays in the free/prospect scan (it is a main leak place);
      // other big platforms are left out.
      const isTelegram = ['t.me', 'telegram.me', 'telegra.ph'].some((d) => host === d || host.endsWith(`.${d}`));
      if ((isMajorPlatform(r.url) && !isTelegram) || isOwnContent(r.url, ownLinks)) continue;
      if (isJoinPageUrl(r.url) || isSearchPageUrl(r.url) || isHomePageUrl(r.url)) continue;
      if (!matchesAlias(alias, r.url, r.title)) continue;
      found.set(r.url, { url: r.url, title: r.title || '', site: host });
    }
  }
  return { results: [...found.values()], queries, failed };
}

// A saved link that today's rules would not keep: a big-platform profile
// page of someone else's account, or a reverse-image result whose only
// reason was a photo match looser than LENS_MAX_DISTANCE.
function failsMatchRules(leak, aliases) {
  const distance = leak.fingerprint_distance ?? null;
  if (isUnverifiedProfilePage(leak.url, aliases, distance)) return true;
  if (leak.source === 'serper_lens' && distance !== null && distance > LENS_MAX_DISTANCE) {
    return !aliases.some((a) => matchesAlias(a, leak.url, (leak.title || '').replace(/^\[Verified match\] /, '')));
  }
  return false;
}

// Scans every active client whose interval has passed (or everyone, with
// force). Runs one at a time; a call while a run is still going is skipped,
// so a long run can't overlap the next hourly check.
// A run that has been going this long is treated as stuck (a request that
// never returned), so it can't block every later check forever.
const SCAN_RUN_STUCK_MS = 3 * 60 * 60 * 1000;
const REPORT_FRESH_SCAN_MS = 2 * 60 * 60 * 1000;
let scanRunStartedAt = null;

async function runDailyScanForAllUsers({ force = false } = {}) {
  if (scanRunStartedAt) {
    const minutes = Math.round((Date.now() - scanRunStartedAt) / 60000);
    if (Date.now() - scanRunStartedAt < SCAN_RUN_STUCK_MS) {
      console.log(`Scan run skipped: the previous run is still going (started ${minutes} min ago).`);
      return [];
    }
    console.warn(`Previous scan run looks stuck (started ${minutes} min ago); starting a new one.`);
  }
  const startedAt = Date.now();
  scanRunStartedAt = startedAt;
  try {
    const active = await db.getActiveUsers();
    // A client whose report is due gets a fresh scan first if their last
    // one is older than REPORT_FRESH_SCAN_MS, so the report is up to date.
    // This also lines each client's scan cycle up with the report hour.
    const now = Date.now();
    const users = active.filter((u) => force || isScanDue(u)
      || (db.isReportDue(u) && (!u.last_scan_at || now - new Date(u.last_scan_at).getTime() > REPORT_FRESH_SCAN_MS)));
    console.log(`Scan check: ${users.length} of ${active.length} active client(s) due${force ? ' (forced)' : ''}.`);
    const results = [];
    for (const user of users) {
      try {
        results.push(await runDailyScanForUser(user));
      } catch (err) {
        console.error(`Scan failed for ${user.email}:`, err.message);
      }
    }
    // Reports that are due for clients who didn't need a scan this time.
    for (const user of await db.getActiveUsers()) {
      try {
        const report = await sendReportIfDue(user);
        if (report.reportSent) console.log(`Report sent to ${user.email} (${report.newLeaks} new item(s)).`);
      } catch (err) {
        console.error(`Report failed for ${user.email}:`, err.message);
      }
    }
    return results;
  } finally {
    // Only clear our own run: a stuck run finishing late mustn't unlock a newer one.
    if (scanRunStartedAt === startedAt) scanRunStartedAt = null;
  }
}

function scanRunInfo() {
  return { running: Boolean(scanRunStartedAt), startedAt: scanRunStartedAt ? new Date(scanRunStartedAt).toISOString() : null };
}

// Allow running manually: `npm run scan-now`
if (require.main === module && process.argv.includes('--run-once')) {
  db.ready
    .then(() => runDailyScanForAllUsers({ force: true }))
    .then((r) => {
      console.log('Scan complete:', r);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { runDailyScanForUser, runDailyScanForAllUsers, sendReportIfDue, scanProspect, buildProductQueries, queriesForUser, googleIndexStatus, scanIntervalHours, isScanDue, scanRunInfo, lastScanStats, GOOGLE_REMOVAL_TOOL_URL };
