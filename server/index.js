/**
 * SentryVo backend
 * --------------------
 * 1. Registration — captures plan, customer type (what they protect),
 *    where they sell, the names and product titles to monitor, and links
 *    to the CUSTOMER'S OWN official pages (proof of ownership — never the
 *    infringing link), then redirects to the hosted checkout.
 * 2. Payment webhooks (billing.js: Lemon Squeezy, Paddle, Polar) — activate the
 *    account once payment succeeds.
 * 3. Real login sessions — a random token stored in the `sessions` table,
 *    set as an httpOnly cookie. Not a JWT — this is intentionally
 *    revocable (logout actually deletes the session row), which a
 *    stateless JWT can't do without extra machinery.
 * 4. Dashboard data endpoints — real per-user leaks/stats from Postgres,
 *    replacing the old static mockup numbers in dashboard.html.
 * 5. Daily cron (see cron.js / scanner.js) — scans, attempts takedowns,
 *    and emails each active subscriber a report on their plan's cadence.
 *
 * IMPORTANT — before going live:
 *   - Set DATABASE_URL to your Neon (or other Postgres) connection string.
 *   - Billing: see billing.js. BILLING_PROVIDER picks the provider for
 *     new checkouts (polar, the default; paddle; lemonsqueezy); the settings
 *     for each are in polar.js, paddle.js and lemonsqueezy.js. Webhook URLs:
 *     /api/polar/webhook, /api/paddle/webhook, /api/lemonsqueezy/webhook.
 */

require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');

const db = require('./db');
const billing = require('./billing');
const { startDailyScanCron } = require('./cron');
const fingerprint = require('./fingerprint');
const { searchGoogle } = require('./googleSearch');
const { cleanCustomerType, cleanSellingPlatforms, customerTypeLabel, cleanOfficialLinks } = require('./constants');
const plans = require('./plans');

const app = express();
app.set('trust proxy', 1); // needed so express-rate-limit sees real visitor IPs behind Render/Railway/etc.

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
// credentials:true + an explicit origin (not '*') are both required for
// cookies to actually work cross-origin between your frontend and backend.
app.use(cors({ origin: ALLOWED_ORIGIN, credentials: true }));
// Basic security headers on every API response.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });
  next();
});
app.use(cookieParser());

const SESSION_COOKIE_NAME = 'sv_session';
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Payment webhooks need the RAW body to verify their signatures, so they
// are registered before the general express.json() body parser. Both
// providers stay live (billing.js): Lemon Squeezy for existing
// subscribers (do not remove this URL while any account is billed there),
// Paddle for new ones once BILLING_PROVIDER=paddle.
function billingWebhook(providerKey) {
  return async (req, res) => {
    try {
      const out = await billing.handleWebhook(providerKey, req.body, req.headers);
      res.status(out.httpStatus).json(out.body);
    } catch (err) {
      console.error(`${billing.provider(providerKey).label} webhook error:`, err.message);
      // Still 200 so the provider doesn't hammer retries for a parsing bug
      // on our side while we fix it — but log loudly so it gets noticed.
      res.status(200).json({ received: true, error: 'processing_failed' });
    }
  };
}
app.post('/api/lemonsqueezy/webhook', express.raw({ type: 'application/json' }), billingWebhook('lemonsqueezy'));
app.post('/api/paddle/webhook', express.raw({ type: 'application/json' }), billingWebhook('paddle'));
app.post('/api/polar/webhook', express.raw({ type: 'application/json' }), billingWebhook('polar'));

// ---------------- Content fingerprints (admin) ----------------
// Usage: POST https://api.sentryvo.com/api/admin/fingerprint/add?key=ADMIN_KEY&userId=ID
// Body: the raw image file (Content-Type: image/jpeg, image/png, image/webp...)
//
// Stores only a 16-character perceptual hash of the client's ORIGINAL photo
// — the image itself is discarded immediately. The scanner then recognises
// re-uploads of that photo (see fingerprint.js). Registered BEFORE the
// general express.json() parser because the body is a raw image, not JSON.
app.post(
  '/api/admin/fingerprint/add',
  express.raw({ type: 'image/*', limit: '12mb' }),
  async (req, res) => {
    if (!checkAdminKey(req, res)) return;
    try {
      const userId = Number(req.query.userId);
      if (!userId) return res.status(400).json({ error: 'userId is required' });
      const user = await db.getUserById(userId);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        return res.status(400).json({ error: 'Send the image file as the raw request body (Content-Type: image/*)' });
      }

      const hashed = await fingerprint.hashImageBuffer(req.body);
      if (!hashed) {
        return res.status(422).json({ error: 'Could not fingerprint this image (unreadable, or too plain/uniform to be distinctive).' });
      }

      const fpLimit = plans.planFor(user).fingerprints;
      const outcome = await db.addFingerprint(userId, hashed.hash, fpLimit);
      if (outcome === 'limit') {
        return res.status(409).json({ error: `Limit reached (${fpLimit} photo fingerprints on the ${plans.planLabel(user.plan)} plan).` });
      }
      const total = await db.countFingerprints(userId);
      res.json({ ok: true, outcome, total });
    } catch (err) {
      console.error('Fingerprint add error:', err.message);
      res.status(500).json({ error: 'Could not process this image.' });
    }
  }
);

app.use(express.json());

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Public settings for checkout.html (Paddle.js). The client token is a
// public, client-side key; the API key never leaves the server.
app.get('/api/billing/config', (req, res) => {
  res.json({
    provider: billing.providerName(),
    paddle: { clientToken: process.env.PADDLE_CLIENT_TOKEN || null, environment: process.env.PADDLE_ENVIRONMENT === 'sandbox' ? 'sandbox' : 'production' },
  });
});

// ---------------- Auth middleware ----------------
async function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.[SESSION_COOKIE_NAME];
    if (!token) return res.status(401).json({ error: 'Not logged in' });

    const session = await db.getSession(token);
    if (!session) return res.status(401).json({ error: 'Session expired — please log in again' });

    const user = await db.getUserById(session.user_id);
    if (!user) return res.status(401).json({ error: 'Account no longer exists' });

    req.user = user;
    next();
  } catch (err) {
    console.error('Auth check failed:', err.message);
    res.status(500).json({ error: 'Authentication check failed' });
  }
}

// ---------------- Free scan (public, no login) ----------------
// Real search, real results — but this is a public, unauthenticated
// endpoint, so it's limited three ways:
//   1. One free scan per visitor, ever. Enforced server-side by a salted
//      hash of the visitor's IP in the free_scans table, plus a long-lived
//      cookie so the same browser stays blocked on a different network.
//   2. A short burst limiter so nobody can hammer the endpoint/database.
//   3. Site-wide: a hard daily cap so anonymous traffic can't eat the
//      Serper.dev quota your paying subscribers' daily scans
//      depend on. Adjust FREE_SCAN_DAILY_SITE_CAP in .env as your quota allows.
// FREE_SCAN_ROUND: change it (in Render's environment settings) to give
// every visitor a new free scan, e.g. after new scan features. It is part
// of the cookie name and of the visitor hash, so earlier cookies and
// free_scans rows simply stop counting; nothing is deleted. Round 2 was the
// reset when the brand (marketplace) option was added.
const FREE_SCAN_ROUND = String(process.env.FREE_SCAN_ROUND || '2').replace(/[^a-z0-9]/gi, '').slice(0, 20) || '2';
const FREE_SCAN_COOKIE_NAME = `sv_free_scan_used_r${FREE_SCAN_ROUND}`;
const FREE_SCAN_USED_MESSAGE = 'You have already used your free scan. Sign up for full protection to see every result and get automatic takedowns.';

const freeScanPerIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: FREE_SCAN_USED_MESSAGE },
});

function freeScanVisitorHash(req) {
  const salt = process.env.FREE_SCAN_SALT || process.env.ADMIN_SECRET_KEY || 'sentryvo-free-scan';
  return crypto.createHash('sha256').update(`${salt}:r${FREE_SCAN_ROUND}:${req.ip}`).digest('hex');
}

let siteWideScanCount = 0;
let siteWideScanResetAt = startOfNextDay();
function startOfNextDay() {
  const d = new Date();
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}
function siteWideCapReached() {
  if (Date.now() >= siteWideScanResetAt) {
    siteWideScanCount = 0;
    siteWideScanResetAt = startOfNextDay();
  }
  const cap = Number(process.env.FREE_SCAN_DAILY_SITE_CAP || 25);
  return siteWideScanCount >= cap;
}

// Brand scans use about 6 searches each instead of the creator scan's
// handful, so they have their own daily cap (FREE_BRAND_SCAN_DAILY_CAP).
let brandScanCount = 0;
let brandScanResetAt = startOfNextDay();
function brandScanCapReached() {
  if (Date.now() >= brandScanResetAt) { brandScanCount = 0; brandScanResetAt = startOfNextDay(); }
  return brandScanCount >= Number(process.env.FREE_BRAND_SCAN_DAILY_CAP || 15);
}

// The instant free scan was replaced on 2027-01-01 by free scan reports
// that the team prepares by hand (free-brand-check.html). It stays off
// unless FREE_SCAN_ENABLED=true is set in Render, so no searches are
// spent on it; the code is kept in case it's switched back on.
const freeScanEnabled = () => process.env.FREE_SCAN_ENABLED === 'true';
const FREE_SCAN_OFF = { error: 'The instant free scan has been replaced by a free scan report prepared by our team. Request one at https://www.sentryvo.com/free-brand-check.html', replaced: true };

app.post('/api/scan/free', freeScanPerIpLimiter, async (req, res) => {
  if (!freeScanEnabled()) return res.status(410).json(FREE_SCAN_OFF);
  let claimedHash = null;
  try {
    // Quotes would break out of the exact-phrase search below, so drop them.
    const alias = String(req.body?.alias || '').replace(/["“”]/g, '').trim();
    if (alias.length < 2) {
      return res.status(400).json({ error: 'Enter a product title or creator name to scan (at least 2 characters).' });
    }
    if (alias.length > 80) {
      return res.status(400).json({ error: 'That is too long — try just the product title or your name.' });
    }
    if (req.cookies?.[FREE_SCAN_COOKIE_NAME]) {
      return res.status(429).json({ error: FREE_SCAN_USED_MESSAGE, alreadyUsed: true });
    }
    if (siteWideCapReached()) {
      return res.status(429).json({ error: 'Free scans are fully booked for today — try again tomorrow, or sign up for continuous protection.' });
    }

    const brandMode = req.body?.mode === 'brand';
    if (brandMode) {
      if (alias.replace(/[^a-z0-9]/gi, '').length < 3) {
        return res.status(400).json({ error: 'Enter your brand name (at least 3 letters or numbers).' });
      }
      if (brandScanCapReached()) {
        return res.status(429).json({ error: 'Free brand scans are fully booked for today. Try again tomorrow, or ask for a free brand check.' });
      }
    }

    const visitorHash = freeScanVisitorHash(req);
    if (!(await db.claimFreeScan(visitorHash, alias))) {
      return res.status(429).json({ error: FREE_SCAN_USED_MESSAGE, alreadyUsed: true });
    }
    claimedHash = visitorHash;

    siteWideScanCount++;
    if (brandMode) {
      // Brands: a short marketplace search (marketplace.js). The results are
      // listings that use the brand name, shown without any "fake" label:
      // many will be genuine resellers, and only a person can judge that.
      brandScanCount++;
      const website = String(req.body?.website || '').trim().slice(0, 200);
      const { runMarketplaceCheck } = require('./marketplace');
      const scan = await runMarketplaceCheck({ brand: alias, quick: true, officialSites: website });
      if (scan.queries && scan.failed === scan.queries) throw new Error('All free brand scan searches failed');
      const visible = scan.results
        .filter((r) => r.status !== 'official' && !(website && r.url.toLowerCase().includes(website.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '').toLowerCase())));
      const listings = visible.filter((r) => r.kind !== 'social')
        .map((r) => ({ url: r.url, title: r.title, site: r.site, price: r.price || '' }));
      // Social accounts whose name uses the brand. Shown as a list of names
      // only: the visitor knows which are theirs.
      const social = visible.filter((r) => r.kind === 'social')
        .map((r) => ({ url: r.url, handle: r.handle, site: r.site }));
      claimedHash = null;
      await db.saveFreeScanResults(visitorHash, [...listings, ...social.map((r) => ({ url: r.url, title: `${r.site} account @${r.handle}` }))].slice(0, 50))
        .catch((e) => console.error('Could not save free scan results:', e.message));
      res.cookie(FREE_SCAN_COOKIE_NAME, '1', { httpOnly: true, secure: true, sameSite: 'none', maxAge: 365 * 24 * 60 * 60 * 1000 });
      return res.json({
        alias,
        mode: 'brand',
        totalFound: listings.length,
        sites: [...new Set(listings.map((r) => r.site))].slice(0, 8),
        results: listings.slice(0, 3),
        socialFound: social.length,
        social: social.slice(0, 5),
      });
    }
    // Same searches and filtering as the admin's prospect scan (scanner.js
    // scanProspect), so the count a creator sees here matches what an
    // outreach email told them: only pages whose address or title names
    // them, on leak / tube / forum / Telegram sites, not their own pages.
    const { scanProspect } = require('./scanner');
    const scan = await scanProspect([alias], []);
    if (scan.queries && scan.failed === scan.queries) throw new Error('All free-scan searches failed');
    const results = scan.results;
    claimedHash = null; // the scan ran, so the free scan is now spent
    // Kept for the optional email signup below (prospect results).
    await db.saveFreeScanResults(visitorHash, results.slice(0, 50))
      .catch((e) => console.error('Could not save free scan results:', e.message));

    res.cookie(FREE_SCAN_COOKIE_NAME, '1', {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });
    res.json({
      alias,
      totalFound: results.length,
      // show a taste; full list is a subscriber feature
      results: results.slice(0, 3).map((r) => ({ url: r.url, title: r.title })),
    });
  } catch (err) {
    console.error('Free scan error:', err.message);
    if (claimedHash) {
      siteWideScanCount = Math.max(0, siteWideScanCount - 1);
      if (req.body?.mode === 'brand') brandScanCount = Math.max(0, brandScanCount - 1);
      await db.releaseFreeScan(claimedHash).catch((e) => console.error('Could not release free scan:', e.message));
    }
    res.status(502).json({ error: 'Scan is temporarily unavailable — please try again shortly.' });
  }
});

// After a free scan, the visitor can leave their email to get the full
// list and help removing the links. This only creates a prospect on the
// admin's prospects page (with the consent date); nothing is emailed
// until the admin approves a message there. The results come from the
// visitor's own scan on the server, never from the request.
app.post('/api/scan/free/signup', freeScanPerIpLimiter, async (req, res) => {
  if (!freeScanEnabled()) return res.status(410).json(FREE_SCAN_OFF);
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (req.body?.consent !== true) {
      return res.status(400).json({ error: 'Tick the box to agree that we can email you about your results.' });
    }
    const prospect = await db.addProspectFromFreeScan(freeScanVisitorHash(req), email);
    if (!prospect) return res.status(400).json({ error: 'Run the free scan first.' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Free scan signup error:', err.message);
    res.status(500).json({ error: 'Could not save your email — please try again shortly.' });
  }
});

// ---------------- Free brand check (manual, by request) ----------------
// A brand asks for a free manual check of marketplaces and social media.
// The request is saved first, then the admin and the brand are emailed; if
// email fails the request is still saved and listed on admin-brand-checks.
const brandCheckLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later or email support@sentryvo.com.' },
});
const BRAND_CHECK_CHANNELS = ['Amazon', 'eBay', 'Etsy', 'Walmart', 'Shopify stores', 'Instagram', 'Facebook', 'TikTok', 'YouTube', 'X', 'Google search', 'Telegram'];

app.post('/api/brand-check', brandCheckLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    // Hidden field that people never fill in; bots often do.
    if (String(b.company_fax || '').trim()) return res.json({ ok: true });
    const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000B-\u001F]/g, '').trim().slice(0, max);
    const check = {
      name: clean(b.name, 120),
      email: clean(b.email, 200).toLowerCase(),
      brand: clean(b.brand, 120),
      website: clean(b.website, 300),
      products: clean(b.products, 1000),
      trademark: clean(b.trademark, 120),
      notes: clean(b.notes, 2000),
      channels: (Array.isArray(b.channels) ? b.channels : []).filter((c) => BRAND_CHECK_CHANNELS.includes(c)).join(', '),
      type: b.type === 'demo' ? 'demo' : 'scan',
      contactTime: clean(b.contact_time, 200),
    };
    if (check.name.length < 2) return res.status(400).json({ error: 'Enter your name.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(check.email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (check.brand.length < 2) return res.status(400).json({ error: 'Enter your brand name.' });
    if (b.consent !== true) return res.status(400).json({ error: 'Tick the box so we can email you about your request.' });
    check.visitorHash = freeScanVisitorHash(req);
    if ((await db.countBrandChecksToday(check.visitorHash)) >= 3) {
      return res.status(429).json({ error: 'You have already sent several requests today. We will reply to those first.' });
    }
    const saved = await db.addBrandCheck(check);
    if (!saved) return res.json({ ok: true, duplicate: true });
    const { sendBrandCheckEmails } = require('./emailReport');
    sendBrandCheckEmails(saved).catch((e) => console.error('Brand check email failed (request saved):', e.message));
    res.json({ ok: true });
  } catch (err) {
    console.error('Brand check error:', err.message);
    res.status(500).json({ error: 'Could not send your request. Please try again shortly or email support@sentryvo.com.' });
  }
});

// ---------------- Marketplace check (admin only) ----------------
// Searches Google and Google Shopping for a brand's listings on
// marketplaces and other shops and marks warning signs (marketplace.js).
// Nothing is saved or reported. About 12 Serper searches per check, so
// there is a daily cap (MARKETPLACE_CHECK_DAILY_CAP, default 20).
let marketplaceChecksToday = 0;
let marketplaceChecksResetAt = startOfNextDay();
app.post('/api/admin/marketplace-check', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const b = req.body || {};
    const brand = String(b.brand || '').trim().slice(0, 80);
    if (brand.replace(/[^a-z0-9]/gi, '').length < 3) return res.status(400).json({ error: 'Enter a brand name (at least 3 letters or numbers).' });
    if (Date.now() >= marketplaceChecksResetAt) { marketplaceChecksToday = 0; marketplaceChecksResetAt = startOfNextDay(); }
    const cap = Number(process.env.MARKETPLACE_CHECK_DAILY_CAP || 20);
    if (marketplaceChecksToday >= cap) return res.status(429).json({ error: `Daily limit of ${cap} marketplace checks reached. Try again tomorrow.` });
    marketplaceChecksToday++;
    const { runMarketplaceCheck } = require('./marketplace');
    const out = await runMarketplaceCheck({
      brand,
      product: String(b.product || '').trim().slice(0, 80),
      officialSites: String(b.officialSites || '').slice(0, 1000),
      authorisedSellers: String(b.authorisedSellers || '').slice(0, 2000),
      photoLinks: String(b.photoLinks || '').slice(0, 2000),
      officialAccounts: String(b.officialAccounts || '').slice(0, 2000),
      normalPrice: b.normalPrice,
      country: String(b.country || 'us'),
      includeAds: b.includeAds !== false,
      includeTikTok: b.includeTikTok !== false,
      includeTemu: b.includeTemu !== false,
    });
    if (out.queries && out.failed === out.queries) {
      marketplaceChecksToday = Math.max(0, marketplaceChecksToday - 1);
      return res.status(502).json({ error: 'All searches failed. Check that SERPER_API_KEY is set and has credits.' });
    }
    res.json({ ...out, checksLeftToday: Math.max(0, cap - marketplaceChecksToday) });
  } catch (err) {
    console.error('Marketplace check error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/brand-checks', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try { res.json({ checks: await db.listBrandChecks() }); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/brand-checks/:id/status', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  const status = String(req.body?.status || '');
  if (!['new', 'in_progress', 'sent', 'closed'].includes(status)) return res.status(400).json({ error: 'Unknown status' });
  try {
    const row = await db.setBrandCheckStatus(Number(req.params.id), status);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ check: row });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------- Rate limits for account endpoints ----------------
// Stops password guessing on /api/login and stops bots from mass-creating
// accounts or spamming password-reset emails.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please wait 15 minutes and try again.' },
});
const accountLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a while and try again.' },
});

const MIN_PASSWORD_LENGTH = 6;

// Sales partner code sent with a sign-up (see script.js). Anything that
// isn't a plain code is ignored rather than failing the sign-up.
function cleanReferralCode(raw) {
  const code = String(raw || '').trim();
  return /^[A-Za-z0-9_-]{1,40}$/.test(code) ? code : null;
}

// SentryVo does not serve adult content (Terms, Rule 8 of the spec). Every
// self-service signup must tick the confirmation; the time is stored.
const NOT_ADULT_ERROR = 'SentryVo does not protect adult content. Please confirm your content is not adult content to continue.';

// Official product pages (ownership proof / own-content list). Returns the
// clean links, or sends a 400 and returns null. `required`: at least one.
function officialLinksOrError(res, input, { required }) {
  const { links, invalid } = cleanOfficialLinks(input);
  if (invalid.length) {
    res.status(400).json({ error: `This doesn't look like a web address: ${String(invalid[0]).slice(0, 80)}. Paste full links such as https://yourname.com/course, one per line.` });
    return null;
  }
  if (required && !links.length) {
    res.status(400).json({ error: 'Add at least one link to your official product page (sales page, course platform, shop or portfolio). It proves ownership and is never reported. Do not paste the leaked link.' });
    return null;
  }
  return links;
}

// Product titles and names (name, brand, username) from a form: a list or
// comma text, trimmed, no duplicates, each at most 120 characters.
function cleanTerms(input) {
  const list = (Array.isArray(input) ? input : String(input || '').split(',')).map((t) => String(t || '').trim().slice(0, 120)).filter(Boolean);
  return [...new Set(list)];
}

// Sends a 400 and returns false when the terms are over the plan's limits.
function termsWithinPlan(res, planKey, products, names) {
  const plan = plans.planFor(planKey);
  if (plan.products !== null && products.length > plan.products) {
    res.status(400).json({ error: `The ${plan.label} plan covers up to ${plan.products} product titles. Remove some or choose a bigger plan.` });
    return false;
  }
  if (plan.names !== null && names.length > plan.names) {
    res.status(400).json({ error: `The ${plan.label} plan covers up to ${plan.names} names and usernames. Remove some or choose a bigger plan.` });
    return false;
  }
  return true;
}

// ---------------- Registration (creates account + starts the checkout, billing.js) ----------------
app.post('/api/register', accountLimiter, async (req, res) => {
  try {
    const { name, email, mobile, password, plan, platforms, aliases, originalLinks } = req.body || {};
    const referralCode = cleanReferralCode(req.body?.referralCode);
    const customerType = cleanCustomerType(req.body?.customerType);

    if (!name || !email || !mobile || !password || !plan) {
      return res.status(400).json({ error: 'name, email, mobile, password and plan are required' });
    }
    if (String(password).length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }
    if (!plans.SIGNUP_PLANS.includes(plan)) {
      return res.status(400).json({ error: `Choose a plan: ${plans.SIGNUP_PLANS.map((k) => plans.planLabel(k)).join(', ')}` });
    }
    if (!customerType) {
      return res.status(400).json({ error: 'Choose what you want to protect: courses or ebooks, photography or art, or other digital products.' });
    }
    const productTerms = cleanTerms(req.body?.products);
    const nameTerms = cleanTerms(aliases);
    if (!productTerms.length && !nameTerms.length) nameTerms.push(String(name).trim());
    if (!termsWithinPlan(res, plan, productTerms, nameTerms)) return;
    if (req.body?.notAdult !== true) {
      return res.status(400).json({ error: NOT_ADULT_ERROR });
    }

    // Where they sell (Gumroad, Teachable, ...): optional, for reference.
    const platformList = cleanSellingPlatforms(platforms);
    const officialLinks = officialLinksOrError(res, originalLinks, { required: true });
    if (!officialLinks) return;

    // No account is created when no payment can be taken for this plan
    // (e.g. Paddle not set up yet), so nobody is left half signed up.
    if (!billing.checkoutReady(plan)) {
      return res.status(503).json({ error: 'Sign-up is paused for a few days while we finish setting up payments. Please try again soon, or contact support@sentryvo.com.' });
    }

    const existing = await db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const userId = await db.createUser({
      name,
      email,
      mobile,
      passwordHash,
      plan,
      platforms: platformList.join(','),
      checkoutRef: null,
      customerType,
      contentAttested: true,
    });
    // Use the row id itself as the checkout reference passed to the payment provider.
    await db.setUserCheckoutRef(userId, String(userId));

    await db.addAliases(userId, productTerms, 'product');
    await db.addAliases(userId, nameTerms, 'name');

    await db.addOriginalLinks(userId, officialLinks);
    if (referralCode) await db.setUserReferralCode(userId, referralCode);
    // Came from an outreach email (?ref=prospect-ID): mark that prospect signed up.
    if (req.body?.prospectRef) await require('./outreach').markSignedUp(req.body.prospectRef, userId).catch(() => {});

    const checkoutUrl = await billing.createCheckout(plan, { userId, name, email, referralCode });

    res.json({ checkoutUrl, userId });
  } catch (err) {
    console.error('Registration error:', err.message);
    res.status(500).json({ error: 'Could not create your account. Please try again shortly.' });
  }
});

// ---------------- Agency registration (owner account + billing) ----------------
// Creates the agency container plus its OWNER as a normal `users` row — this
// deliberately reuses the exact same Lemon Squeezy checkout + webhook
// activation flow as individual registration above, so nothing about
// payment handling needed to change. Only Starter/Growth are self-serve;
// Enterprise is routed to the Contact Sales form on agencies.html instead.
app.post('/api/register/agency', accountLimiter, async (req, res) => {
  try {
    const { agencyName, ownerName, email, mobile, password, tier } = req.body || {};
    const referralCode = cleanReferralCode(req.body?.referralCode);

    if (!agencyName || !ownerName || !email || !mobile || !password || !tier) {
      return res.status(400).json({ error: 'agencyName, ownerName, email, mobile, password and tier are required' });
    }
    if (String(password).length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }
    if (!['agency_starter', 'agency_growth'].includes(tier)) {
      return res.status(400).json({ error: 'tier must be "agency_starter" or "agency_growth" (Enterprise uses the Contact Sales form instead)' });
    }
    if (req.body?.notAdult !== true) {
      return res.status(400).json({ error: NOT_ADULT_ERROR });
    }

    if (!billing.checkoutReady(tier)) {
      return res.status(503).json({ error: 'Sign-up is paused for a few days while we finish setting up payments. Please try again soon, or contact support@sentryvo.com.' });
    }

    const existing = await db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const agencyId = await db.createAgency({ name: agencyName, tier });

    const passwordHash = bcrypt.hashSync(password, 10);
    const ownerId = await db.createUser({
      name: ownerName,
      email,
      mobile,
      passwordHash,
      plan: tier, // stored for display purposes, same field individual users use for 'single'/'multi'
      platforms: '', // the owner isn't necessarily a content creator themselves
      checkoutRef: null,
      agencyId,
      role: 'agency_owner',
      contentAttested: true,
    });
    await db.setUserCheckoutRef(ownerId, String(ownerId));
    if (referralCode) await db.setUserReferralCode(ownerId, referralCode);
    if (req.body?.prospectRef) await require('./outreach').markSignedUp(req.body.prospectRef, ownerId).catch(() => {});

    const checkoutUrl = await billing.createCheckout(tier, { userId: ownerId, name: ownerName, email, referralCode });

    res.json({ checkoutUrl, agencyId, ownerId });
  } catch (err) {
    console.error('Agency registration error:', err.message);
    res.status(500).json({ error: 'Could not create your agency account. Please try again shortly.' });
  }
});

// ---------------- Login (real session, httpOnly cookie) ----------------
app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const user = await db.getUserByEmail(email);
    if (!user || !bcrypt.compareSync(String(password || ''), user.password_hash || '')) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
    await db.createSession(token, user.id, expiresAt);

    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: true, // requires HTTPS — both your frontend and backend already use it
      sameSite: 'none', // needed since frontend (GitHub Pages) and backend (Render) are different domains
      maxAge: SESSION_DURATION_MS,
    });

    res.json({ ok: true, name: user.name, plan: user.plan, status: user.status, role: user.role });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed. Please try again shortly.' });
  }
});

app.post('/api/logout', async (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE_NAME];
  if (token) await db.deleteSession(token);
  // Must repeat the attributes the cookie was set with, or browsers ignore
  // the clear on a cross-site (GitHub Pages -> Render) request.
  res.clearCookie(SESSION_COOKIE_NAME, { httpOnly: true, secure: true, sameSite: 'none' });
  res.json({ ok: true });
});

// ---------------- Forgot / reset password ----------------
const RESET_TOKEN_DURATION_MS = 60 * 60 * 1000; // 1 hour

app.post('/api/forgot-password', accountLimiter, async (req, res) => {
  try {
    const email = req.body?.email;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const user = await db.getUserByEmail(email);
    // Deliberately the SAME response whether or not the account exists —
    // this stops a visitor from using this form to check which email
    // addresses have a SentryVo account (a real, if minor, privacy leak
    // if the two cases returned different messages).
    const genericResponse = {
      ok: true,
      message: 'If an account exists with that email, a password reset link has been sent.',
    };

    if (!user) {
      return res.json(genericResponse);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + RESET_TOKEN_DURATION_MS);
    await db.createPasswordResetToken(token, user.id, expiresAt);

    const siteUrl = process.env.SENTRYVO_SITE_URL || 'https://www.sentryvo.com';
    const resetUrl = `${siteUrl}/reset-password.html?token=${token}`;

    const { sendPasswordResetEmail } = require('./emailReport');
    await sendPasswordResetEmail(user.email, resetUrl);

    res.json(genericResponse);
  } catch (err) {
    console.error('Forgot-password error:', err.message);
    // Still return the generic message even on an internal error, for the
    // same account-enumeration reason as above — log the real error
    // server-side instead of exposing it to the visitor.
    res.json({ ok: true, message: 'If an account exists with that email, a password reset link has been sent.' });
  }
});

app.post('/api/reset-password', loginLimiter, async (req, res) => {
  try {
    const { token, newPassword } = req.body || {};
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'token and newPassword are required' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }

    const resetRecord = await db.getPasswordResetToken(token);
    if (!resetRecord) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });
    }

    const passwordHash = bcrypt.hashSync(newPassword, 10);
    await db.setUserPasswordHash(resetRecord.user_id, passwordHash);
    await db.deleteUserSessions(resetRecord.user_id); // sign out everywhere after a reset
    await db.deletePasswordResetToken(token); // single-use — can't be replayed

    res.json({ ok: true, message: 'Password updated — you can log in with your new password now.' });
  } catch (err) {
    console.error('Reset-password error:', err.message);
    res.status(500).json({ error: 'Could not reset your password. Please try again shortly.' });
  }
});

// ---------------- Dashboard data (real, per logged-in user) ----------------
// Both endpoints default to the logged-in user's own data. An agency owner
// can pass ?userId=X to view a specific creator on their roster instead —
// authorization requires either viewing yourself, or being the agency_owner
// of that user's agency (never anyone else's account).
async function resolveTargetUser(req) {
  const requestedId = req.query?.userId;
  if (!requestedId || Number(requestedId) === req.user.id) {
    return req.user;
  }
  if (req.user.role !== 'agency_owner') {
    return null; // not authorized to view anyone else's data
  }
  const target = await db.getUserById(requestedId);
  if (!target || target.agency_id !== req.user.agency_id) {
    return null; // not your roster
  }
  return target;
}

app.get('/api/dashboard/summary', requireAuth, async (req, res) => {
  try {
    const target = await resolveTargetUser(req);
    if (!target) {
      return res.status(403).json({ error: 'Not authorized to view this account' });
    }
    const summary = await db.getLeakSummary(target.id);
    const aliases = await db.getAliasesForUser(target.id);
    const originalLinks = await db.getOriginalLinksForUser(target.id);
    res.json({
      name: target.name,
      email: target.email,
      plan: target.plan,
      status: target.status,
      role: target.role,
      platforms: (target.platforms || '').split(',').filter(Boolean),
      customerType: target.customer_type || null,
      customerTypeLabel: customerTypeLabel(target.customer_type),
      planLabel: plans.planLabel(target.plan),
      terms: await db.getAliasesWithKind(target.id),
      // Usage against the plan's limits, for the dashboard and upgrade prompt.
      usage: plans.usageFor(target, { ...(await db.countAliasesByKind(target.id)), fingerprints: await db.countFingerprints(target.id) }),
      reportFrequencyDays: target.report_frequency_days,
      lastReportAt: target.last_report_at,
      aliases,
      originalLinks,
      customerPortalUrl: target.ls_customer_portal_url || null,
      // Service ending (endservice.js): the date, and whether it has ended.
      serviceEndsAt: target.ending_at || null,
      serviceEnded: Boolean(target.ended_at),
      summary,
    });
  } catch (err) {
    console.error('Dashboard summary error:', err.message);
    res.status(500).json({ error: 'Could not load dashboard data' });
  }
});

// The customer's data to keep: JSON (everything) or Excel (the links).
// Works whatever the account's status, so a cancelled customer can still
// download it. Agency owners can download a creator's (?userId=).
app.get('/api/dashboard/export', requireAuth, async (req, res) => {
  try {
    const target = await resolveTargetUser(req);
    if (!target) return res.status(403).json({ error: 'Not authorized to view this account' });
    const day = new Date().toISOString().slice(0, 10);
    if (req.query.format === 'xlsx') {
      const { buildLeakExcelBuffer } = require('./excelReport');
      const leaks = await db.getAllLeaksForUser(target.id, { limit: 100000, offset: 0 });
      const buffer = await buildLeakExcelBuffer(target, leaks, await db.getLeakSummary(target.id));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="sentryvo-links-${day}.xlsx"`);
      return res.send(Buffer.from(buffer));
    }
    const data = await require('./endservice').buildExport(target);
    res.setHeader('Content-Disposition', `attachment; filename="sentryvo-data-${day}.json"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Data export error:', err.message);
    res.status(500).json({ error: 'Could not build your data export' });
  }
});

app.get('/api/dashboard/leaks', requireAuth, async (req, res) => {
  try {
    const target = await resolveTargetUser(req);
    if (!target) {
      return res.status(403).json({ error: 'Not authorized to view this account' });
    }
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const leaks = await db.getAllLeaksForUser(target.id, { limit, offset });
    res.json({ leaks });
  } catch (err) {
    console.error('Dashboard leaks error:', err.message);
    res.status(500).json({ error: 'Could not load leak data' });
  }
});

// ---------------- Dashboard: Brand Profile & account management ----------------
// Adds one alias to the logged-in user's own account — powers the Brand
// Profile tab's "add a stage name" form.
app.post('/api/dashboard/add-alias', requireAuth, async (req, res) => {
  try {
    const alias = req.body?.alias?.trim().slice(0, 120);
    if (!alias) return res.status(400).json({ error: 'alias is required' });
    const kind = req.body?.kind === 'product' ? 'product' : 'name';
    // Plan limit (plans.js): at the limit, say so and offer the next plan.
    const plan = plans.planFor(req.user);
    const limit = kind === 'product' ? plan.products : plan.names;
    const counts = await db.countAliasesByKind(req.user.id);
    if (limit !== null && (kind === 'product' ? counts.products : counts.names) >= limit) {
      const next = plans.upgradeFrom(req.user.plan);
      return res.status(403).json({
        error: `Your ${plan.label} plan covers ${limit} ${kind === 'product' ? 'product titles' : 'names and usernames'}.${next ? ` Upgrade to ${plans.planLabel(next)} for more.` : ''}`,
        limitReached: true,
        upgradeTo: next,
      });
    }
    await db.addAliases(req.user.id, [alias], kind);
    res.json({ ok: true, message: `Added "${alias}" to your monitored ${kind === 'product' ? 'product titles' : 'names'}` });
  } catch (err) {
    console.error('Add alias error:', err.message);
    res.status(500).json({ error: 'Could not add alias' });
  }
});

// Adds one original-content link (proof of ownership) — same isOwnContent
// exclusion in scanner.js reads from this same table, so adding a link
// here immediately protects that platform from ever being flagged as a leak.
app.post('/api/dashboard/add-original-link', requireAuth, async (req, res) => {
  try {
    const url = req.body?.url?.trim();
    if (!url) return res.status(400).json({ error: 'url is required' });
    const links = officialLinksOrError(res, [url], { required: true });
    if (!links) return;
    await db.addOriginalLinks(req.user.id, links);
    res.json({ ok: true, message: 'Added — this link will never be flagged as a copy going forward' });
  } catch (err) {
    console.error('Add original link error:', err.message);
    res.status(500).json({ error: 'Could not add link' });
  }
});

// Change password while logged in — different from the forgot-password
// flow, which is for when you DON'T have access to your account. This
// requires knowing your current password first.
app.post('/api/dashboard/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'currentPassword and newPassword are required' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a new password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }
    if (!bcrypt.compareSync(String(currentPassword), req.user.password_hash || '')) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    const newHash = bcrypt.hashSync(newPassword, 10);
    await db.setUserPasswordHash(req.user.id, newHash);
    // Keep this browser signed in; sign out every other device.
    await db.deleteUserSessions(req.user.id, req.cookies?.[SESSION_COOKIE_NAME]);
    res.json({ ok: true, message: 'Password updated' });
  } catch (err) {
    console.error('Change password error:', err.message);
    res.status(500).json({ error: 'Could not update password' });
  }
});

// ---------------- Agency: roster + adding creators ----------------
function requireAgencyOwner(req, res) {
  if (req.user.role !== 'agency_owner') {
    res.status(403).json({ error: 'This account is not an agency owner' });
    return false;
  }
  return true;
}

// Returns the agency's info plus every creator on the roster, each with
// their own leak summary — the main data source for agency-dashboard.html.
app.get('/api/agency/roster', requireAuth, async (req, res) => {
  if (!requireAgencyOwner(req, res)) return;
  try {
    const agency = await db.getAgencyById(req.user.agency_id);
    const members = await db.getAgencyMembers(req.user.agency_id);

    const membersWithSummary = await Promise.all(
      members.map(async (m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        status: m.status,
        platforms: (m.platforms || '').split(',').filter(Boolean),
        summary: await db.getLeakSummary(m.id),
      }))
    );

    res.json({
      agency: { id: agency.id, name: agency.name, tier: agency.tier, maxCreators: agency.max_creators },
      ownerStatus: req.user.status, // whether the agency's own subscription is active
      memberCount: membersWithSummary.length,
      members: membersWithSummary,
    });
  } catch (err) {
    console.error('Agency roster error:', err.message);
    res.status(500).json({ error: 'Could not load agency roster' });
  }
});

// Adds a new creator to the agency's roster. No separate Lemon Squeezy
// checkout — the agency already pays for the whole roster, so the new
// creator's account is active immediately, up to the tier's creator limit.
app.post('/api/agency/add-creator', requireAuth, async (req, res) => {
  if (!requireAgencyOwner(req, res)) return;
  try {
    if (req.user.status !== 'active') {
      return res.status(402).json({ error: 'Your agency subscription is not active yet — complete checkout before adding creators.' });
    }

    const agency = await db.getAgencyById(req.user.agency_id);
    if (agency.max_creators !== null) {
      const currentCount = await db.countAgencyMembers(req.user.agency_id);
      if (currentCount >= agency.max_creators) {
        return res.status(400).json({ error: `Your ${agency.tier.replace('agency_', '')} plan covers up to ${agency.max_creators} creators. Upgrade your tier to add more.` });
      }
    }

    const { name, email, password, platforms, aliases, originalLinks } = req.body || {};
    const customerType = cleanCustomerType(req.body?.customerType);
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email and password are required' });
    }
    if (!customerType) {
      return res.status(400).json({ error: 'Choose what this creator or brand protects: courses or ebooks, photography or art, or other digital products.' });
    }
    if (req.body?.notAdult !== true) {
      return res.status(400).json({ error: NOT_ADULT_ERROR });
    }
    if (String(password).length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }

    const existing = await db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const platformList = cleanSellingPlatforms(platforms);
    const officialLinks = officialLinksOrError(res, originalLinks, { required: true });
    if (!officialLinks) return;
    const passwordHash = bcrypt.hashSync(password, 10);

    const memberId = await db.createUser({
      name,
      email,
      mobile: '', // optional for agency-added creators
      passwordHash,
      plan: agency.tier,
      platforms: platformList.join(','),
      checkoutRef: null,
      agencyId: req.user.agency_id,
      role: 'agency_member',
      customerType,
      contentAttested: true,
    });

    const productTerms = cleanTerms(req.body?.products);
    const nameTerms = cleanTerms(aliases);
    if (!productTerms.length && !nameTerms.length) nameTerms.push(String(name).trim());
    await db.addAliases(memberId, productTerms, 'product');
    await db.addAliases(memberId, nameTerms, 'name');

    await db.addOriginalLinks(memberId, officialLinks);

    res.json({ ok: true, memberId, message: `${name} added to your roster and active immediately` });
  } catch (err) {
    console.error('Add creator error:', err.message);
    res.status(500).json({ error: 'Could not add creator. Please try again shortly.' });
  }
});

// ---------------- One-click leak actions from the admin digest email ----------------
// "Not a leak" and "Approve" links in the digest open a confirmation page;
// the change only happens when the button on that page is pressed (POST),
// so mail scanners that open links automatically can't trigger it. Each
// link is signed for one leak and one action (leakActionToken).
function leakActionPage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlServer(title)} · SentryVo</title></head>
<body style="margin:0;background:#F3F5F9;font-family:Arial,sans-serif;color:#0E1A2B">
<div style="max-width:560px;margin:40px auto;padding:28px;background:#fff;border-radius:14px;border:1px solid #e3dfeb">
<h2 style="margin:0 0 14px;color:#2556E8">${escapeHtmlServer(title)}</h2>${body}</div></body></html>`;
}

function escapeHtmlServer(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function checkLeakAction(params, res) {
  const { LEAK_ACTIONS, leakActionToken } = require('./constants');
  const id = Number(params.id);
  const action = String(params.a || '');
  if (!process.env.ADMIN_SECRET_KEY || !Number.isInteger(id) || !LEAK_ACTIONS.includes(action)
      || !safeEqual(String(params.t || ''), leakActionToken(id, action))) {
    res.status(403).send(leakActionPage('Link not valid', '<p>This link is not valid. Use the buttons in the latest SentryVo digest email.</p>'));
    return null;
  }
  const leak = await db.getLeakById(id);
  if (!leak) {
    res.status(404).send(leakActionPage('Link not found', '<p>This link is no longer in SentryVo.</p>'));
    return null;
  }
  return { id, action, leak };
}

app.get('/api/leak-action', async (req, res) => {
  try {
    const found = await checkLeakAction(req.query, res);
    if (!found) return;
    const { id, action, leak } = found;
    const user = await db.getUserById(leak.user_id);
    const what = action === 'approve'
      ? 'Approve this link? The client will see it in their dashboard and next report.'
      : 'Mark this link as not a leak? It will be removed from the client\'s dashboard and future reports, and no takedown will be sent for it.';
    const done = leak.status === 'dismissed' ? '<p style="color:#888">This link is already marked as not a leak.</p>'
      : action === 'approve' && leak.approved_at ? '<p style="color:#888">This link is already approved.</p>' : '';
    res.send(leakActionPage(action === 'approve' ? 'Approve link' : 'Not a leak', `
      <p style="word-break:break-all"><a href="${escapeHtmlServer(leak.url)}" target="_blank" rel="noopener noreferrer" style="color:#0E1A2B">${escapeHtmlServer(leak.url)}</a></p>
      <p style="color:#5D5677;font-size:.9rem">Client: ${escapeHtmlServer(user ? `${user.name} (${user.email})` : `#${leak.user_id}`)}</p>
      ${done || `<p>${what}</p>
      <form method="post" action="/api/leak-action">
        <input type="hidden" name="id" value="${id}"><input type="hidden" name="a" value="${action}"><input type="hidden" name="t" value="${escapeHtmlServer(req.query.t)}">
        <button style="background:${action === 'approve' ? '#0B8F7C' : '#2556E8'};color:#fff;border:0;border-radius:8px;padding:12px 22px;font-size:1rem;font-weight:bold;cursor:pointer">${action === 'approve' ? 'Yes, approve' : 'Yes, not a leak'}</button>
      </form>`}`));
  } catch (err) {
    console.error('Leak action page failed:', err.message);
    res.status(500).send(leakActionPage('Something went wrong', '<p>Please try again in a moment.</p>'));
  }
});

app.post('/api/leak-action', express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const found = await checkLeakAction(req.body || {}, res);
    if (!found) return;
    const { id, action, leak } = found;
    if (action === 'approve') {
      if (leak.status === 'dismissed') {
        return res.send(leakActionPage('Not approved', '<p>This link was already marked as not a leak, so it was not approved.</p>'));
      }
      await db.approveLeak(id);
      console.log(`Leak ${id} approved by admin from the digest.`);
      return res.send(leakActionPage('Approved', `<p>Done. The client will see this link in their dashboard and next report.</p><p style="word-break:break-all;color:#5D5677">${escapeHtmlServer(leak.url)}</p>`));
    }
    await db.markLeakStatus(id, 'dismissed');
    console.log(`Leak ${id} marked not a leak by admin from the digest.`);
    res.send(leakActionPage('Removed', `<p>Done. This link is marked as not a leak and won't appear in the client's dashboard or reports.</p><p style="word-break:break-all;color:#5D5677">${escapeHtmlServer(leak.url)}</p>`));
  } catch (err) {
    console.error('Leak action failed:', err.message);
    res.status(500).send(leakActionPage('Something went wrong', '<p>Please try again in a moment.</p>'));
  }
});

// ---------------- Scheduled check for an outside scheduler ----------------
// For hosts that sleep when idle (Render free plan): have cron-job.org call
// https://api.sentryvo.com/api/cron/tick?key=ADMIN_KEY every hour. It does
// exactly what the built-in hourly check does — scans only the clients that
// are due and sends the daily admin digest — so calling it often costs no
// extra Serper credits. It answers straight away and works in the background,
// so the scheduler's request timeout doesn't matter.
app.all('/api/cron/tick', (req, res) => {
  if (!checkAdminKey(req, res)) return;
  const { runScheduledCheck } = require('./cron');
  runScheduledCheck('tick').catch((err) => console.error('Scheduled check failed:', err.message));
  res.status(202).json({ ok: true, started: true });
});

// ---------------- Schedule status ----------------
// https://api.sentryvo.com/api/admin/schedule-status?key=ADMIN_KEY
// Shows whether the hourly check is running, and for every active client
// when they were last scanned / emailed and when the next of each is due.
app.get('/api/admin/schedule-status', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { scheduleStatus } = require('./cron');
    const { scanIntervalHours, isScanDue } = require('./scanner');
    const { formatLocalTime, REPORT_HOUR, REPORT_TIMEZONE } = require('./constants');
    const at = (ms) => (ms ? new Date(ms).toISOString() : null);
    const clients = (await db.getActiveUsers()).map((u) => {
      const lastScan = u.last_scan_at ? new Date(u.last_scan_at).getTime() : null;
      const lastReport = u.last_report_at ? new Date(u.last_report_at).getTime() : null;
      return {
        id: u.id,
        email: u.email,
        plan: u.plan,
        scanEveryHours: scanIntervalHours(u),
        reportEveryDays: u.report_frequency_days,
        lastScanAt: at(lastScan),
        scanDueNow: isScanDue(u),
        lastReportAt: at(lastReport),
        nextReport: lastReport ? `${u.report_frequency_days} day(s) after ${formatLocalTime(lastReport)}, from ${REPORT_HOUR}:00 ${REPORT_TIMEZONE} time` : 'next check',
        reportDueNow: db.isReportDue(u),
      };
    });
    res.json({ ok: true, ...scheduleStatus(), activeClients: clients.length, clients });
  } catch (err) {
    console.error('Schedule status failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Manual trigger for testing the scan pipeline ----------------
// GET version: just visit this URL directly in a browser, no extra tools needed.
app.get('/api/scan/run-now', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { runDailyScanForAllUsers } = require('./scanner');
    const results = await runDailyScanForAllUsers({ force: true });
    res.json({ ok: true, usersScanned: results.length });
  } catch (err) {
    console.error('Manual scan trigger failed:', err.message);
    res.status(500).json({ error: 'Scan failed to run' });
  }
});

// POST version, for anyone using a tool like Postman/curl instead.
app.post('/api/scan/run-now', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { runDailyScanForAllUsers } = require('./scanner');
    const results = await runDailyScanForAllUsers({ force: true });
    res.json({ ok: true, usersScanned: results.length });
  } catch (err) {
    console.error('Manual scan trigger failed:', err.message);
    res.status(500).json({ error: 'Scan failed to run' });
  }
});

// ---------------- Manual trigger for testing SMTP in isolation ----------------
// Sends one bare test email, independent of the scan/report pipeline — the
// fastest way to confirm SMTP_HOST/PORT/USER/PASS actually work without
// needing an active subscriber or waiting for the daily cron.
//
// GET version: just visit this URL directly in a browser, no extra tools
// needed — e.g. https://api.sentryvo.com/api/test-email?to=you@example.com
app.get('/api/test-email', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { sendTestEmail } = require('./emailReport');
    const to = req.query?.to || process.env.SMTP_USER;
    if (!to) {
      return res.status(400).json({ error: 'Add ?to=you@example.com to the URL' });
    }
    await sendTestEmail(to);
    res.json({ ok: true, message: `Test email sent to ${to}` });
  } catch (err) {
    console.error('Test email failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST version, for anyone using a tool like Postman/curl instead.
app.post('/api/test-email', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { sendTestEmail } = require('./emailReport');
    const to = req.body?.to || process.env.SMTP_USER;
    if (!to) {
      return res.status(400).json({ error: 'Provide { "to": "you@example.com" } in the request body' });
    }
    await sendTestEmail(to);
    res.json({ ok: true, message: `Test email sent to ${to}` });
  } catch (err) {
    console.error('Test email failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Emergency admin: find & deactivate an account ----------------
// No admin panel exists yet — these two browser-visitable routes are a
// stopgap for exactly one situation: a test/mistaken account went live and
// needs to be found and stopped from being scanned again, fast, without
// needing direct database access.
//
// Protected by a shared secret (ADMIN_SECRET_KEY in .env) so a random
// visitor can't look up or modify real subscriber accounts just by finding
// the URL. Treat this key like a password — don't share it, don't commit
// it to a public file.
function checkAdminKey(req, res) {
  // The X-Admin-Key header is preferred (it doesn't end up in browser
  // history or server logs); ?key= still works for the existing admin pages.
  const key = String(req.get('x-admin-key') || req.query?.key || '');
  const expected = process.env.ADMIN_SECRET_KEY;
  if (!expected || expected === 'change_me_to_something_random') {
    res.status(500).json({ error: 'ADMIN_SECRET_KEY is not configured — set it in your environment first' });
    return false;
  }
  if (!safeEqual(key, expected)) {
    res.status(401).json({ error: 'Invalid or missing ?key=' });
    return false;
  }
  return true;
}

// Constant-time comparison, so the key can't be guessed one character at a
// time by measuring response times.
function safeEqual(a, b) {
  const bufA = crypto.createHash('sha256').update(a).digest();
  const bufB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

// Usage: https://api.sentryvo.com/api/admin/google-delist?userId=ID&key=YOUR_ADMIN_KEY
//   optional: &all=yes  include links already marked as submitted to Google
//
// Returns the client's leak PAGE links that still need a Google removal
// (delisting) request — not removed, not dismissed, and not already exported.
// Paste them into Google's DMCA form (see formUrl). After submitting, call
// POST /api/admin/google-delist/mark with { userId, leakIds } so the next
// export only contains new links.
app.get('/api/admin/google-delist', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { googleDelistUrl, GOOGLE_DMCA_FORM_URL } = require('./constants');
    const userId = Number(req.query.userId);
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    const user = await db.getUserById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const leaks = await db.getLeaksForGoogleDelist(userId, { includeSubmitted: req.query.all === 'yes' });
    const seen = new Set();
    const items = [];
    for (const leak of leaks) {
      const url = googleDelistUrl(leak);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      items.push({ leakId: leak.id, url });
    }
    // One page can carry several leaks (an album page + its images) —
    // report every leak id behind a page so marking one marks them all.
    const idsByUrl = new Map();
    for (const leak of leaks) {
      const url = googleDelistUrl(leak);
      if (!url) continue;
      if (!idsByUrl.has(url)) idsByUrl.set(url, []);
      idsByUrl.get(url).push(leak.id);
    }
    res.json({
      ok: true,
      client: { id: user.id, name: user.name, email: user.email },
      formUrl: GOOGLE_DMCA_FORM_URL,
      count: items.length,
      urls: items.map((i) => i.url),
      leakIds: Array.from(idsByUrl.values()).flat(),
    });
  } catch (err) {
    console.error('Google delist export error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Body: { userId, leakIds: [1,2,3] } — marks those leaks as submitted to Google.
app.post('/api/admin/google-delist/mark', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const userId = Number(req.body?.userId);
    const ids = (Array.isArray(req.body?.leakIds) ? req.body.leakIds : []).map(Number).filter(Number.isInteger);
    if (!userId || !ids.length) return res.status(400).json({ error: 'userId and leakIds are required' });
    const marked = await db.markGoogleSubmitted(userId, ids);
    res.json({ ok: true, marked });
  } catch (err) {
    console.error('Google delist mark error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/fingerprint/count?userId=ID&key=YOUR_ADMIN_KEY
// ---------------- Reference images for reverse image search (admin) ----------------
// Public URLs of a client's own photos, searched daily with Google Lens
// (scanner.js runReverseImageSearch). The preview images of their official
// pages are used automatically; add more here.
// Usage: GET  /api/admin/reference-images?userId=ID&key=KEY          (list)
//        POST /api/admin/reference-images/add?userId=ID&key=KEY      body { "urls": ["https://..."] }
//        GET  /api/admin/reference-images/clear?userId=ID&key=KEY    (remove all)
app.get('/api/admin/reference-images', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  const userId = Number(req.query.userId);
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  res.json({ userId, urls: await db.getReferenceImages(userId) });
});

app.post('/api/admin/reference-images/add', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const userId = Number(req.query.userId);
    const user = userId ? await db.getUserById(userId) : null;
    if (!user) return res.status(404).json({ error: 'User not found' });
    const urls = Array.isArray(req.body?.urls) ? req.body.urls : [];
    const outcome = { added: 0, skipped: [] };
    for (const raw of urls.slice(0, db.MAX_REFERENCE_IMAGES_PER_USER)) {
      const url = String(raw || '').trim();
      if (!/^https:\/\/[^\s]+$/i.test(url)) { outcome.skipped.push({ url, reason: 'must be a public https:// image URL' }); continue; }
      const r = await db.addReferenceImage(userId, url);
      if (r === 'added') outcome.added++;
      else outcome.skipped.push({ url, reason: r === 'limit' ? `limit of ${db.MAX_REFERENCE_IMAGES_PER_USER} reached` : 'already added' });
    }
    res.json({ ok: true, ...outcome, total: (await db.getReferenceImages(userId)).length });
  } catch (err) {
    console.error('Reference image add error:', err.message);
    res.status(500).json({ error: 'Could not save reference images' });
  }
});

app.get('/api/admin/reference-images/clear', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  const userId = Number(req.query.userId);
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  res.json({ ok: true, removed: await db.clearReferenceImages(userId) });
});

app.get('/api/admin/fingerprint/count', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const userId = Number(req.query.userId);
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    res.json({ ok: true, userId, total: await db.countFingerprints(userId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/fingerprint/clear?userId=ID&key=YOUR_ADMIN_KEY&confirm=yes
// Removes all stored fingerprints for one client (e.g. to re-upload a cleaner set).
app.get('/api/admin/fingerprint/clear', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const userId = Number(req.query.userId);
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    if (req.query.confirm !== 'yes') return res.status(400).json({ error: 'Add &confirm=yes to confirm' });
    res.json({ ok: true, removed: await db.clearFingerprints(userId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Usage: POST https://api.sentryvo.com/api/admin/replace-aliases?key=YOUR_ADMIN_KEY
// Body: { userId, aliases: ["kitsykat", "jaxi asmr"] }
//
// Wipes this user's existing aliases and replaces them with the given list
// — for fixing aliases that were entered wrong (e.g. full search phrases
// like "kitsykat nude" or "kitsykat only fans" instead of just the plain
// stage name "kitsykat"). buildTextQueries() in scanner.js already adds
// "leaked", "nude", "naked", platform names, and site: filters around
// whatever you put here — so this field should only ever hold the bare
// name/username to monitor, nothing more.
app.post('/api/admin/replace-aliases', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { userId, aliases } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const aliasList = Array.isArray(aliases)
      ? aliases
      : String(aliases || '').split(',').map((a) => a.trim());

    const user = await db.getUserById(userId);
    if (!user) return res.status(404).json({ error: `No user found with id ${userId}` });

    const saved = await db.replaceAliases(userId, aliasList);
    res.json({ ok: true, message: `Aliases for ${user.email} replaced`, aliases: saved });
  } catch (err) {
    console.error('Admin replace-aliases failed:', err.message);
    res.status(400).json({ error: err.message || 'Could not replace aliases' });
  }
});

// Replaces a client's list of official links (their own pages, never reported).
// Body: { userId, links: ["https://...", ...] }  (array, or one link per line)
app.post('/api/admin/replace-original-links', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { userId, links } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    const user = await db.getUserById(userId);
    if (!user) return res.status(404).json({ error: `No user found with id ${userId}` });
    const list = (Array.isArray(links) ? links : String(links || '').split(/[\n,]+/))
      .map((l) => String(l).trim()).filter(Boolean);
    const bad = list.find((l) => !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(l));
    if (bad) return res.status(400).json({ error: `Not a full link (start with https://): ${bad}` });
    const saved = await db.replaceOriginalLinks(userId, list);
    res.json({ ok: true, message: `Original links for ${user.email} saved`, links: saved });
  } catch (err) {
    console.error('Admin replace-original-links failed:', err.message);
    res.status(400).json({ error: err.message || 'Could not save links' });
  }
});

// Puts a client's links marked "Removed" back to "DMCA Sent" so the stricter
// removal check re-tests them (links that are really gone become Removed again).
// Usage: https://api.sentryvo.com/api/admin/restore-removed?userId=ID&key=ADMIN_KEY
app.get('/api/admin/restore-removed', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const userId = req.query?.userId;
    if (!userId) return res.status(400).json({ error: 'Add ?userId=ID to the URL' });
    const removed = await db.getLeaksByStatus(userId, 'removed');
    for (const leak of removed) await db.markLeakStatus(leak.id, 'reported');
    res.json({ ok: true, restored: removed.length, message: 'They will be re-checked on the next scan.' });
  } catch (err) {
    console.error('Admin restore-removed failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/find-user?alias=kitsykat&key=YOUR_ADMIN_KEY
// Searches both aliases and email addresses (partial match, case-insensitive).
app.get('/api/admin/find-user', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const term = req.query?.alias || req.query?.email || req.query?.q;
    if (!term) {
      return res.status(400).json({ error: 'Add ?alias=searchterm (or ?email=...) to the URL' });
    }
    const users = await db.findUsersByAliasOrEmail(term);
    for (const u of users) u.originalLinks = await db.getOriginalLinksForUser(u.id);
    res.json({ ok: true, count: users.length, users });
  } catch (err) {
    console.error('Admin find-user failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/deactivate-user?id=USER_ID&key=YOUR_ADMIN_KEY
// Sets the account's status to 'cancelled' — getActiveUsers() (used by the
// daily scan) will stop including it immediately. Does NOT delete any data
// or leaks already recorded — it only stops future scanning/emailing.
app.get('/api/admin/deactivate-user', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const id = req.query?.id;
    if (!id) {
      return res.status(400).json({ error: 'Add ?id=USER_ID to the URL — get this from /api/admin/find-user first' });
    }
    const user = await db.getUserById(id);
    if (!user) {
      return res.status(404).json({ error: `No user found with id ${id}` });
    }
    await db.setUserStatus(id, 'cancelled');
    res.json({ ok: true, message: `User ${user.email} (id ${id}) set to cancelled — will no longer be scanned or emailed` });
  } catch (err) {
    console.error('Admin deactivate-user failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/activate-user?id=USER_ID&key=YOUR_ADMIN_KEY
// Manually flips an account to 'active' WITHOUT a real payment — exists
// specifically so you can see the dashboard populated with real scan data
// for testing purposes, without needing to run a real transaction through
// your own linked bank account. Only ever use this on accounts you
// control/created yourself for testing — never on a real customer's
// account, since that would give them access without them actually paying.
app.get('/api/admin/activate-user', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const id = req.query?.id;
    if (!id) {
      return res.status(400).json({ error: 'Add ?id=USER_ID to the URL — get this from /api/admin/find-user first' });
    }
    const user = await db.getUserById(id);
    if (!user) {
      return res.status(404).json({ error: `No user found with id ${id}` });
    }
    await db.setUserStatus(id, 'active');
    res.json({ ok: true, message: `User ${user.email} (id ${id}) set to active — will be included in the next scan` });
  } catch (err) {
    console.error('Admin activate-user failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/delete-user?id=USER_ID&key=YOUR_ADMIN_KEY&confirm=yes
// PERMANENTLY deletes the account and everything tied to it (aliases,
// original links, leaks, reports, sessions) — there is no undo. Requires
// &confirm=yes explicitly in the URL so a stray click or bookmark can't
// accidentally wipe a real account. For most cleanup, deactivate-user above
// is the safer choice — only use this when you actually want the record
// gone entirely (e.g. a test account, or freeing up an email for reuse).
app.get('/api/admin/delete-user', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const id = req.query?.id;
    if (!id) {
      return res.status(400).json({ error: 'Add ?id=USER_ID to the URL — get this from /api/admin/find-user first' });
    }
    if (req.query?.confirm !== 'yes') {
      return res.status(400).json({
        error: 'This permanently deletes the account and cannot be undone. Add &confirm=yes to the URL to proceed.',
      });
    }
    const user = await db.getUserById(id);
    if (!user) {
      return res.status(404).json({ error: `No user found with id ${id}` });
    }
    const deleted = await db.deleteUser(id);
    res.json({ ok: true, message: `Permanently deleted user ${deleted.email} (id ${id}) and all associated data` });
  } catch (err) {
    console.error('Admin delete-user failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/reset-password?id=USER_ID&newPassword=SOMETHING&key=YOUR_ADMIN_KEY
// Sets a new password for an account whose password was forgotten — keeps
// all their data intact (unlike delete-user). The new password is hashed
// with bcrypt before storage, same as at registration; it's never stored
// or logged in plain text.
app.get('/api/admin/reset-password', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const id = req.query?.id;
    const newPassword = req.query?.newPassword;
    if (!id || !newPassword) {
      return res.status(400).json({ error: 'Add both ?id=USER_ID and &newPassword=SOMETHING to the URL' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Choose a password at least ${MIN_PASSWORD_LENGTH} characters long` });
    }
    const user = await db.getUserById(id);
    if (!user) {
      return res.status(404).json({ error: `No user found with id ${id}` });
    }
    const passwordHash = bcrypt.hashSync(newPassword, 10);
    await db.setUserPasswordHash(id, passwordHash);
    res.json({ ok: true, message: `Password reset for ${user.email} — you can log in with the new password now` });
  } catch (err) {
    console.error('Admin reset-password failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Site contact email lookup (manually verified) ----------------
// Re-report: puts reported/removed links on the listed sites back to "found" so the
// next scan sends new notices to those sites' current emails (one notice per site).
// Check the email list first. Then run /api/scan/run-now to send right away.
// Usage: https://api.sentryvo.com/api/admin/rereport?domains=fapello.com,nudostar.com[&userId=ID]&key=YOUR_ADMIN_KEY
app.get('/api/admin/rereport', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const domains = String(req.query?.domains || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!domains.length) return res.status(400).json({ error: 'Add ?domains=site1.com,site2.com to the URL' });
    const reset = await db.resetLeaksForDomains(domains, req.query?.userId || null);
    res.json({ ok: true, domains, reset, message: 'Run /api/scan/run-now to send the new notices now, or wait for the next scan.' });
  } catch (err) {
    console.error('Admin rereport failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/site-emails/list?key=YOUR_ADMIN_KEY
app.get('/api/admin/site-emails/list', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const entries = await db.listSiteContactEmails();
    res.json({ ok: true, count: entries.length, entries });
  } catch (err) {
    console.error('Admin site-emails/list failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/site-emails/add?domain=example.com&email=dmca@example.com&key=YOUR_ADMIN_KEY
// Adds a new entry, or updates the email if that domain already exists —
// this is how you add or change entries going forward, one at a time.
app.get('/api/admin/site-emails/add', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const domain = req.query?.domain?.toLowerCase().replace(/^www\./, '');
    const email = req.query?.email;
    if (!domain || !email) {
      return res.status(400).json({ error: 'Add both ?domain=example.com and &email=dmca@example.com to the URL' });
    }
    await db.upsertSiteContactEmail(domain, email);
    res.json({ ok: true, message: `Saved: ${domain} -> ${db.cleanSiteEmail(email)}` });
  } catch (err) {
    console.error('Admin site-emails/add failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Same as /add but sent in the request body, so characters like "+" arrive
// intact. Used by admin-site-emails.html. Body: { domain, email }
app.post('/api/admin/site-emails/save', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const domain = String(req.body?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (!domain || !domain.includes('.')) return res.status(400).json({ error: 'Enter a website like example.com' });
    await db.upsertSiteContactEmail(domain, req.body?.email);
    res.json({ ok: true, domain, email: db.cleanSiteEmail(req.body?.email) });
  } catch (err) {
    console.error('Admin site-emails/save failed:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/site-emails/delete?domain=example.com&key=YOUR_ADMIN_KEY
app.get('/api/admin/site-emails/delete', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const domain = req.query?.domain?.toLowerCase().replace(/^www\./, '');
    if (!domain) {
      return res.status(400).json({ error: 'Add ?domain=example.com to the URL' });
    }
    await db.deleteSiteContactEmail(domain);
    res.json({ ok: true, message: `Removed: ${domain}` });
  } catch (err) {
    console.error('Admin site-emails/delete failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// One-time bulk import of the 124 manually-verified domain/email pairs
// supplied when this feature was built. Safe to run more than once —
// upsertSiteContactEmail overwrites rather than duplicates. Visit this
// URL once after deploying, then use /add and /delete above for anything
// going forward instead of re-running this.
// Usage: https://api.sentryvo.com/api/admin/site-emails/seed?key=YOUR_ADMIN_KEY
app.get('/api/admin/site-emails/seed', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const seedData = [
      { domain: 'leakedzone.com', email: 'contact.leakedzone@gmail.com' },
      { domain: 'leakgallery.com', email: 'dmca@leakgallery.com' },
      { domain: 'wildskirts.com', email: 'hello.wildskirts@gmail.com' },
      { domain: 'fapomania.com', email: 'fapomania990+dmca@gmail.com' },
      { domain: 'leaks4fap.com', email: 'abuseandpr@leaks4fap.com' },
      { domain: 'rapelust.com', email: 'rapelust.com@gmail.com' },
      { domain: 'playvids.com', email: 'legal@playvids.com' },
      { domain: 'pornuvexa.com', email: 'sandleradams490@gmail.com' },
      { domain: 'pornvod18.com', email: 'breckieh07@gmail.com' },
      { domain: 'nudevista.net', email: 'dmca@nudevista.com' },
      { domain: 'youjizz.com', email: 'youjizzadmin@gmail.com' },
      { domain: 'motherless.xxx', email: 'dmca@motherless.xxx' },
      { domain: 'eporner.com', email: 'notice@dmcanow.io' },
      { domain: 'cz.thefappening.plus', email: 'johnstevensonday+dmca@gmail.com' },
      { domain: 'porno.supply', email: 'help@porno.supply' },
      { domain: 'bunkr.cr', email: 'support@bunker.services' },
      { domain: 'forums.socialmediagirls.com', email: 'socialmediagirls-takedown@proton.me' },
      { domain: 'fotosdemujeresdesnudas.com', email: 'notice@fotosdemujeresdesnudas.com' },
      { domain: 'topfapgirlspics.com', email: 'piava@topfapgirlspics.com' },
      { domain: 'masterfap.net', email: 'dmcamasterfap@protonmail.com' },
      { domain: 'fapexy.com', email: 'fapexyweb@gmail.com' },
      { domain: 'bilibili.com', email: 'legal-notice@bilibili.com' },
      { domain: 'reddxxx.com', email: 'contact@reddxxx.com' },
      { domain: 'shemalevids.org', email: 'shemalevids.reuploads@proton.me' },
      { domain: 'transporn.cc', email: 'alesldvnikv@gmail.com' },
      { domain: 'xxx-porn-hub.com', email: 'copyright@xxx-porn-hub.com' },
      { domain: 'tubegalore.com', email: 'dmca@tubetraffic.com' },
      { domain: 'fapellino.com', email: 'fapellino@gmail.com' },
      { domain: 'ibj.tw', email: 'abuse@onlyfuns.win' },
      { domain: 'imagenespng.net', email: 'abuse@cutefans.win' },
      { domain: 'picazor.com', email: 'dmca@picazor.com' },
      { domain: 'tyler-brown.com', email: 'abuse@tyler-brown.com' },
      { domain: 'iceporn.com', email: 'copyright@iceporn.com' },
      { domain: 'of.celebexposed.com', email: 'contact@of.celebexposed.com' },
      { domain: 'fapachi.com', email: 'adminfap@fapachi.com' },
      { domain: 'pimpbunny.com', email: 'valevy00z@gmail.com' },
      { domain: 'fapmenu.com', email: 'admincrew@fapmenu.com' },
      { domain: 'ilovnudes.com', email: 'shreyasharmasky@gmail.com' },
      { domain: 'actionviewphotography.com', email: 'abuse@actionviewphotography.com' },
      { domain: 'mym-db.com', email: 'contact@mym-db.com' },
      { domain: 'ashemaletube.com', email: 'dmca@ashemaletube.com' },
      { domain: 'mat6tube.com', email: 'abuse@mat6tube.com' },
      { domain: 'noodlemagazine.com', email: 'abuse@noodlemagazine.com' },
      { domain: 'senjo-pianist.jp', email: 'abuse@cutefans.win' },
      { domain: 'ukdevilz.com', email: 'abuse@ukdevilz.com' },
      { domain: 'simpthots.com', email: 'simpthots@proton.me' },
      { domain: 'infotourism.news', email: 'contact@cutefans.win' },
      { domain: 'erome.com', email: 'contact@erome.com' },
      { domain: 'thefappening2015.com', email: 'lamelamer8@gmail.com' },
      { domain: 'fap.thefappening.one', email: 'lamelamer8@gmail.com' },
      { domain: 'fuckingdate.net', email: 'dmca@fuckingdate.net' },
      { domain: 'glamourhound.com', email: 'dmca@glamourhound.com' },
      { domain: 'hdporn.pics', email: 'abuse@hdporn.pics' },
      { domain: 'nsfw.xxx', email: 'abuse@nsfw.xxx' },
      { domain: 'nudegirls.wiki', email: 'abuse@nudegirls.wiki' },
      { domain: 'pornpics.click', email: 'help@pornpics.click' },
      { domain: 'xpics.me', email: 'help@xpics.me' },
      { domain: 'fapezy.com', email: 'fapezyofficial@gmail.com' },
      { domain: 'fapodrop.com', email: 'abusedrop@fapodrop.com' },
      { domain: 'theasmrindex.com', email: 'info@theasmrindex.com' },
      { domain: 'fapeza.com', email: 'fapezan@gmail.com' },
      { domain: 'kemono.su', email: 'legal@kemono.su' },
      { domain: 'thefapomania.info', email: 'fapomania990@gmail.com' },
      { domain: 'nudostar.com', email: 'nudodmca@gmail.com' },
      { domain: 'rndigitalprint.pk', email: 'abuse@cutefans.win' },
      { domain: 'thefappeningblog.com', email: 'thefappeningabuses@gmail.com' },
      { domain: 'fapopedia-net.zproxy.org', email: 'johnnysinsmom@gmail.com' },
      { domain: 'fapopedia.net', email: 'johnnysinsmom@gmail.com' },
      { domain: 'nudostar.tv', email: 'johnnysinsmom@gmail.com' },
      { domain: 'topfapgirls1.com', email: 'piava@topfapgirls1.com' },
      { domain: 'faponic.com', email: 'faponic@gmail.com' },
      { domain: 'cambb.xxx', email: 'info@cambb.xxx' },
      { domain: 'emart.cl', email: 'abuse@cutefans.win' },
      { domain: 'sushikoi.mx', email: 'abuse@cutefans.win' },
      { domain: 'nudogram.com', email: 'nudogram@gmail.com' },
      { domain: 'erothots.co', email: 'erothots@proton.me' },
      { domain: 'leakedmodels.com', email: 'leakedmodmca@gmail.com' },
      { domain: 'fappeningbook.com', email: 'lopapopator@gmail.com' },
      { domain: 'thefap.org', email: 'dmca@thefap.org' },
      { domain: 'sexiezpix.com', email: 'hdpic2020@gmail.com' },
      { domain: 'thefappening.plus', email: 'johnstevensonday@gmail.com' },
      { domain: 'fapello.com', email: 'johnfapello@gmail.com' },
      { domain: 'criew.com', email: 'criewstats@gmail.com' },
      { domain: 'yufap.com', email: 'legalyufap@gmail.com' },
      { domain: 'shemaleleaks.com', email: 'shemalesdmca@gmail.com' },
      { domain: 'radio-gold.rs', email: 'abuse@cutefans.win' },
      { domain: 'a-lohas.jp', email: 'abuse@cutefans.win' },
      { domain: 'amaporn.com', email: 'dmca@amaporn.com' },
      { domain: 'ebonygalore.com', email: 'dmca@adultwebmasternet.com' },
      { domain: 'ebony8.com', email: 'dmcalegalreport@gmail.com' },
      { domain: 'exporntoons.net', email: 'abuse@exporntoons.net' },
      { domain: 'allpornimages.com', email: 'report@allpornimages.com' },
      { domain: 'analpics.org', email: 'contact@analpics.org' },
      { domain: 'asspictures.org', email: 'andrew.webm@protonmail.com' },
      { domain: 'boobspics.org', email: 'contact@boobspics.org' },
      { domain: 'freepornpicss.com', email: 'dmca@freepornpicss.com' },
      { domain: 'gfpornpictures.com', email: 'dmca@gfpornpictures.com' },
      { domain: 'givemeporn.club', email: 'mzx001@pm.me' },
      { domain: 'gonewildarchive.net', email: 'gwarchive@protonmail.com' },
      { domain: 'hdnudes.net', email: 'andrew.webm@protonmail.com' },
      { domain: 'lesbianpics.org', email: 'andrew.webm@protonmail.com' },
      { domain: 'nude-pics.net', email: 'contact@nude-pics.net' },
      { domain: 'nude-pics.org', email: 'report@nude-pics.org' },
      { domain: 'nudeteen.org', email: 'andrew.webm@protonmail.com' },
      { domain: 'nudeporn.org', email: 'andrew.webm@protonmail.com' },
      { domain: 'onlyaccounts.io', email: 'contact@onlyaccounts.io' },
      { domain: 'pornr.net', email: 'contact@pornr.net' },
      { domain: 'qckprn.com', email: 'qckprn@gmail.com' },
      { domain: 'redd.tube', email: 'copy@reddit.tube' },
      { domain: 'scrolller.com', email: 'report@scrolller.com' },
      { domain: 'sexbizlaw.com', email: 'contact@sexbizlaw.com' },
      { domain: 'sexpornpictures.com', email: 'dmca@sexpornpictures.com' },
      { domain: 'sexypictures.org', email: 'andrew.webm@protonmail.com' },
      { domain: 'sexypornpictures.org', email: 'report@sexypornpictures.org' },
      { domain: 'smutty.com', email: 'dmca@smutty.com' },
      { domain: 'super-porn.net', email: 'watchporn.net@gmail.com' },
      { domain: 'thefap.net', email: 'monster98.tk@gmail.com' },
      { domain: 'thefaphub.com', email: 'support@thefaphub.com' },
      { domain: 'watch-porn.net', email: 'watchporn.net@gmail.com' },
      { domain: 'watchporn.pics', email: 'dmca@watchporn.pics' },
      { domain: 'xxxnudes.net', email: 'andrew.webm@protonmail.com' },
      { domain: 'xxxscroll.com', email: 'info@xxxscroll.com' },
      { domain: 'xxxpornpics.net', email: 'contact@xxxpornpics.net' },
      { domain: 'fapshots.com', email: 'admin@fapshots.com' },
    ];
    for (const { domain, email } of seedData) {
      await db.upsertSiteContactEmail(domain, email);
    }
    res.json({ ok: true, message: `Seeded ${seedData.length} domain/email pairs` });
  } catch (err) {
    console.error('Admin site-emails/seed failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Usage: https://api.sentryvo.com/api/admin/send-digest-now?key=YOUR_ADMIN_KEY
// Manually triggers the consolidated admin digest (major-platform +
// Google Images items needing manual reporting, across all active users) —
// useful for testing without waiting for the daily cron. Same "only items
// not already sent" logic as the automatic version in cron.js.
app.get('/api/admin/send-digest-now', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { sendAdminDigestIfNeeded } = require('./cron');
    const result = await sendAdminDigestIfNeeded({ includeSent: req.query.all === 'yes' });
    if (result && result.error) return res.status(500).json({ ok: false, error: result.error });
    res.json({ ok: true, itemsEmailed: result ? result.sent : 0, message: result && result.sent ? 'Digest emailed to your admin address' : 'Nothing to send' });
  } catch (err) {
    console.error('Manual digest trigger failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Admin: end service to an account, with notice ----------------
// admin-end-service.html. POST /api/admin/end-service {email, days (30), reason, note}
// marks the account to end in `days` days and emails the customer the
// notice; scanning and reports continue until then (endservice.js).
// POST /api/admin/end-service/undo {email} removes the end date (before it passes).
// GET /api/admin/end-service lists the accounts marked to end.
// GET /api/admin/export?email= downloads a customer's data (JSON).
app.get('/api/admin/end-service', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    res.json({ accounts: await db.getEndingUsers(), defaultDays: require('./endservice').END_NOTICE_DAYS });
  } catch (err) {
    console.error('End-service list error:', err.message);
    res.status(500).json({ error: 'Could not load the list' });
  }
});

app.post('/api/admin/end-service', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const endservice = require('./endservice');
    const user = await db.getUserByEmail(String(req.body?.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No account with that email' });
    if (user.ended_at) return res.status(400).json({ error: `Service for this account already ended on ${new Date(user.ended_at).toISOString().slice(0, 10)}` });
    if (user.role === 'agency_member') return res.status(400).json({ error: 'This creator belongs to an agency. End the agency owner\'s account instead, or remove the creator from the agency.' });
    const reasonKey = Object.keys(endservice.REASONS).includes(req.body?.reason) ? req.body.reason : 'adult_content';
    const note = String(req.body?.note || '').trim().slice(0, 1000) || null;
    const out = await endservice.startEnding(user, { days: req.body?.days, reasonKey, note });
    res.json({
      ok: true,
      endsAt: out.user.ending_at,
      noticeSent: out.noticeSent,
      noticeError: out.noticeError,
      reminder: user.billing_provider === 'polar'
        ? "Cancel this customer's subscription in Polar so it ends by this date and they are not charged again."
        : user.billing_provider === 'paddle'
        ? "Cancel this customer's subscription in Paddle so it ends by this date and they are not charged again."
        : 'This customer was billed through Lemon Squeezy (store suspended): check that no further payment can be taken.',
    });
  } catch (err) {
    console.error('End-service error:', err.message);
    res.status(500).json({ error: 'Could not mark the account' });
  }
});

app.post('/api/admin/end-service/undo', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const user = await db.getUserByEmail(String(req.body?.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No account with that email' });
    if (user.ended_at) return res.status(400).json({ error: 'The end date already passed and the account is cancelled. Reactivate it by hand if needed.' });
    await db.clearEnding(user.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('End-service undo error:', err.message);
    res.status(500).json({ error: 'Could not undo' });
  }
});

app.get('/api/admin/export', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const user = await db.getUserByEmail(String(req.query.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No account with that email' });
    const data = await require('./endservice').buildExport(user);
    res.setHeader('Content-Disposition', `attachment; filename="sentryvo-data-${user.id}-${new Date().toISOString().slice(0, 10)}.json"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Admin export error:', err.message);
    res.status(500).json({ error: 'Could not build the export' });
  }
});

// ---------------- Admin: send a client's full report right now ----------------
// GET /api/admin/send-report?key=ADMIN_KEY&email=client@example.com[&scan=1]
// Emails the client (admin gets a copy for admin-added clients) a report with
// every link found so far. With scan=1 it runs a fresh scan for that client
// first. Returns the exact error if the email can't be sent.
app.get('/api/admin/send-report', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const user = await db.getUserByEmail(String(req.query.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No client with that email' });
    if (user.status !== 'active') return res.status(400).json({ error: `Client status is "${user.status}", not active` });

    let scanResult = null;
    if (req.query.scan === '1') {
      const { runDailyScanForUser } = require('./scanner');
      scanResult = await runDailyScanForUser(user);
      if (scanResult.reportSent) return res.json({ ok: true, message: 'Scanned and report sent', scanResult });
    }

    const leaks = (await db.getAllLeaksForUser(user.id, { limit: 2000, offset: 0 })).filter((l) => l.status !== 'dismissed');
    const summary = await db.getLeakSummary(user.id);
    const { sendDailyReportEmail } = require('./emailReport');
    const mail = await sendDailyReportEmail(user, leaks, summary);
    await db.logReportSent(user.id, leaks.length);
    await db.markReportSentNow(user.id);
    res.json({ ok: true, message: `Report with ${leaks.length} link(s) handed to the mail server for ${user.email}`, mail, scanResult });
  } catch (err) {
    console.error('Admin send-report error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Admin: prospect outreach (see outreach.js) ----------------
// Used by admin-prospects.html with the X-Admin-Key header. Prospects are
// creators who are not clients; nothing here sends takedowns or reports.
function prospectView(p) {
  const outreach = require('./outreach');
  return { ...p, own_links: undefined, dm_template: outreach.dmTemplate(p), footer_preview: p.contact_email ? outreach.footer(p) : null };
}
const adminProspect = (handler) => async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    await handler(req, res);
  } catch (err) {
    if (!err.status) console.error('Prospect admin error:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
};
const prospectId = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) { const e = new Error('Bad prospect id'); e.status = 400; throw e; }
  return id;
};

app.get('/api/admin/prospects', adminProspect(async (req, res) => {
  const outreach = require('./outreach');
  res.json({ ok: true, stats: await outreach.stats(), regions: outreach.REGIONS, prospects: (await db.listProspects()).map(prospectView) });
}));

// Body: one lead or { leads: [...] }. A lead: { handle?, aliases?, sourceUrl?, region?, notes? }.
app.post('/api/admin/prospects', adminProspect(async (req, res) => {
  const outreach = require('./outreach');
  const leads = Array.isArray(req.body?.leads) ? req.body.leads : [req.body || {}];
  if (leads.length > 500) return res.status(400).json({ error: 'At most 500 leads at a time' });
  const added = [], skipped = [];
  for (const lead of leads) {
    let sourceUrl = String(lead.sourceUrl || lead.source_url || '').trim() || null;
    if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) sourceUrl = `https://${sourceUrl}`;
    if (sourceUrl) { try { new URL(sourceUrl); } catch { sourceUrl = null; } }
    const handle = String(lead.handle || '').trim().replace(/^@/, '') || (sourceUrl && outreach.handleFromUrl(sourceUrl));
    if (!handle || handle.length > 80) { skipped.push(lead); continue; }
    const aliases = outreach.parseAliases(handle, lead.aliases).join(', ');
    const region = Object.keys(outreach.REGIONS).includes(lead.region) ? lead.region : 'unknown';
    added.push(prospectView(await db.addProspect({ handle, aliases, sourceUrl, region, notes: String(lead.notes || '').slice(0, 1000) || null })));
  }
  res.json({ ok: true, added: added.length, skipped: skipped.length, prospects: added });
}));

app.put('/api/admin/prospects/:id', adminProspect(async (req, res) => {
  const outreach = require('./outreach');
  const id = prospectId(req);
  const b = req.body || {};
  const fields = {};
  if (b.handle !== undefined) fields.handle = String(b.handle).trim().slice(0, 80);
  if (b.aliases !== undefined) fields.aliases = outreach.parseAliases(fields.handle || (await db.getProspect(id))?.handle, b.aliases).join(', ');
  if (b.region !== undefined && Object.keys(outreach.REGIONS).includes(b.region)) fields.region = b.region;
  if (b.notes !== undefined) fields.notes = String(b.notes).slice(0, 1000);
  if (b.sourceUrl !== undefined) fields.source_url = String(b.sourceUrl).trim() || null;
  if (b.contactEmail !== undefined) {
    const email = String(b.contactEmail).trim().toLowerCase();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'That email address does not look right' });
    fields.contact_email = email || null;
    // An address typed by the admin must still be one the creator published:
    // the page where it is listed is required (and shown in the email).
    if (email) {
      const page = String(b.contactSource || '').trim();
      if (!/^https?:\/\/\S+$/i.test(page)) return res.status(400).json({ error: 'Add the address of the page where the creator published this email' });
      fields.contact_source = page;
    }
  }
  if (b.subject !== undefined) fields.draft_subject = String(b.subject).slice(0, 200);
  if (b.body !== undefined) fields.draft_body = String(b.body).slice(0, 5000);
  // Admin status changes: replied (stops the follow-up), skipped, or back to new.
  if (b.action === 'replied') Object.assign(fields, { status: 'replied', replied_at: new Date().toISOString() });
  if (b.action === 'skip') fields.status = 'skipped';
  if (b.action === 'reopen') fields.status = 'new';
  const p = await db.updateProspect(id, fields);
  if (!p) return res.status(404).json({ error: 'Prospect not found' });
  res.json({ ok: true, prospect: prospectView(p) });
}));

app.delete('/api/admin/prospects/:id', adminProspect(async (req, res) => {
  await db.deleteProspect(prospectId(req));
  res.json({ ok: true });
}));

app.get('/api/admin/prospects/:id/results', adminProspect(async (req, res) => {
  res.json({ ok: true, results: await db.getProspectResults(prospectId(req)) });
}));

app.post('/api/admin/prospects/:id/scan', adminProspect(async (req, res) => {
  const out = await require('./outreach').scanProspectById(prospectId(req));
  res.json({ ok: true, ...out, prospect: prospectView(out.prospect) });
}));

app.post('/api/admin/prospects/:id/find-contact', adminProspect(async (req, res) => {
  res.json({ ok: true, prospect: prospectView(await require('./outreach').findContactById(prospectId(req))) });
}));

app.post('/api/admin/prospects/:id/draft', adminProspect(async (req, res) => {
  res.json({ ok: true, prospect: prospectView(await require('./outreach').makeDraft(prospectId(req))) });
}));

app.post('/api/admin/prospects/:id/approve', adminProspect(async (req, res) => {
  const out = await require('./outreach').approve(prospectId(req), { subject: req.body?.subject, body: req.body?.body });
  res.json({ ok: true, sentNow: out.sentNow, prospect: prospectView(out.prospect) });
}));

// ---------------- Outreach opt-out (public, signed link) ----------------
// GET shows a page with an Unsubscribe button (mail scanners that open links
// can't unsubscribe anyone); POST unsubscribes. Mail clients' one-click
// unsubscribe (List-Unsubscribe-Post) also POSTs here with the link's query.
app.get('/api/outreach/opt-out', (req, res) => {
  const { checkOptOutToken } = require('./outreach');
  const email = String(req.query.e || '').toLowerCase();
  if (!email || !checkOptOutToken(email, req.query.t)) {
    return res.status(400).send(leakActionPage('Link not valid', '<p>This unsubscribe link is not valid. Reply to the email and we will remove you by hand.</p>'));
  }
  res.send(leakActionPage('Unsubscribe', `<p>Stop all emails from SentryVo to <strong>${escapeHtmlServer(email)}</strong>?</p>
    <form method="post" action="/api/outreach/opt-out?e=${encodeURIComponent(email)}&amp;t=${escapeHtmlServer(req.query.t)}">
      <button style="background:#2556E8;color:#fff;border:0;border-radius:8px;padding:12px 22px;font-size:1rem;font-weight:bold;cursor:pointer">Unsubscribe</button>
    </form>`));
});

app.post('/api/outreach/opt-out', express.urlencoded({ extended: false }), async (req, res) => {
  const { checkOptOutToken } = require('./outreach');
  const email = String(req.query.e || req.body?.e || '').toLowerCase();
  const token = req.query.t || req.body?.t;
  if (!email || !checkOptOutToken(email, token)) return res.status(400).send(leakActionPage('Link not valid', '<p>This unsubscribe link is not valid.</p>'));
  try {
    await db.blockEmail(email, 'opt-out');
    console.log('Outreach: an address opted out.');
    res.send(leakActionPage('Unsubscribed', '<p>Done. You won\'t receive any more emails from SentryVo.</p>'));
  } catch (err) {
    console.error('Opt-out failed:', err.message);
    res.status(500).send(leakActionPage('Something went wrong', '<p>Please reply to the email and we will remove you by hand.</p>'));
  }
});

// ---------------- Admin: send a client's results email now ----------------
// GET /api/admin/send-results-email?email=client@example.com&key=ADMIN_KEY
// Sends the results summary (results.js) for the period since their last one.
app.get('/api/admin/send-results-email', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const user = await db.getUserByEmail(String(req.query.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No client with that email' });
    const stats = await require('./results').sendResultsEmail(user);
    res.json({ ok: true, sentTo: user.email, stats });
  } catch (err) {
    console.error('Admin send-results-email failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Admin: partner referrals ----------------
// https://api.sentryvo.com/api/admin/referrals?key=ADMIN_KEY[&code=KITSY][&rate=20][&format=json]  (rate defaults to 20, or env PARTNER_COMMISSION_RATE)
// For partners paid by hand (no Lemon Squeezy account): a partner shares
// https://www.sentryvo.com/?aff=CODE, the site remembers the code for 60
// days and saves it on the account of anyone who signs up (users.referral_code).
// This page lists, per code, every account that signed up with it, whether
// it is paying now, and — with &rate= (commission %) — this month's
// commission on the paying ones at their regular monthly price.
const PLAN_MONTHLY_PRICE = { single: 50, multi: 100, agency_starter: 200, agency_growth: 500 };
const PLAN_LABEL = { single: 'Single', multi: 'Multiple', agency_starter: 'Agency Starter', agency_growth: 'Agency Growth', agency_enterprise: 'Agency Enterprise' };

app.get('/api/admin/referrals', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const filter = String(req.query.code || '').trim().toLowerCase();
    const rawRate = req.query.rate !== undefined && req.query.rate !== '' ? Number(req.query.rate) : Number(process.env.PARTNER_COMMISSION_RATE || 20);
    const rate = Math.min(100, Math.max(0, rawRate || 0));
    const now = Date.now();
    const partners = new Map();
    for (const u of await db.getReferredUsers()) {
      const key = u.referral_code.toLowerCase();
      if (filter && key !== filter) continue;
      if (!partners.has(key)) partners.set(key, { code: u.referral_code, clients: [] });
      const paying = u.status === 'active';
      const price = PLAN_MONTHLY_PRICE[u.plan] ?? null;
      partners.get(key).clients.push({
        name: u.name,
        email: u.email,
        plan: PLAN_LABEL[u.plan] || u.plan,
        status: u.status,
        paying,
        signedUp: u.created_at,
        monthsAsCustomer: Math.max(1, Math.ceil((now - new Date(u.created_at).getTime()) / (30.44 * 86400000))),
        monthlyPrice: price,
      });
    }
    const list = [...partners.values()].map((p) => {
      const paying = p.clients.filter((c) => c.paying);
      const monthlyRevenue = paying.reduce((sum, c) => sum + (c.monthlyPrice || 0), 0);
      return {
        ...p,
        signups: p.clients.length,
        payingNow: paying.length,
        monthlyRevenue,
        commission: rate ? Math.round(monthlyRevenue * rate) / 100 : null,
      };
    });

    if (req.query.format === 'json') return res.json({ ok: true, rate: rate || null, partners: list });

    const date = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const statusText = (c) => (c.paying ? '<span style="color:#0B8F7C;font-weight:bold">Paying</span>'
      : c.status === 'pending_payment' ? '<span style="color:#888">Signed up, not paid</span>'
      : `<span style="color:#C0392B">${escapeHtmlServer(c.status)}</span>`);
    const sections = list.map((p) => `
      <h2 style="margin:34px 0 4px">Code: ${escapeHtmlServer(p.code)}</h2>
      <p style="margin:0 0 4px;color:#5D5677">Partner link: <strong>https://www.sentryvo.com/?aff=${escapeHtmlServer(p.code)}</strong></p>
      <p style="margin:0 0 10px">${p.signups} sign-up(s) · <strong>${p.payingNow} paying now</strong> · $${p.monthlyRevenue}/month at regular prices${p.commission !== null ? ` · <strong style="color:#2556E8">commission this month at ${rate}%: $${p.commission.toFixed(2)}</strong>` : ''}</p>
      <table style="width:100%;border-collapse:collapse;font-size:.9rem">
        <tr style="text-align:left;color:#857E9E;font-size:.78rem"><th style="padding:6px 8px">Client</th><th style="padding:6px 8px">Plan</th><th style="padding:6px 8px">Status</th><th style="padding:6px 8px">Signed up</th><th style="padding:6px 8px">Months</th><th style="padding:6px 8px">Price/month</th></tr>
        ${p.clients.map((c) => `<tr style="border-top:1px solid #eee">
          <td style="padding:7px 8px"><strong>${escapeHtmlServer(c.name)}</strong><br><span style="color:#888;font-size:.8rem">${escapeHtmlServer(c.email)}</span></td>
          <td style="padding:7px 8px">${escapeHtmlServer(c.plan)}</td><td style="padding:7px 8px">${statusText(c)}</td>
          <td style="padding:7px 8px;white-space:nowrap">${date(c.signedUp)}</td><td style="padding:7px 8px">${c.monthsAsCustomer}</td>
          <td style="padding:7px 8px">${c.monthlyPrice === null ? 'custom' : '$' + c.monthlyPrice}</td></tr>`).join('')}
      </table>`).join('');

    res.set('Cache-Control', 'no-store').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Partner referrals · SentryVo</title></head>
<body style="margin:0;background:#F3F5F9;font-family:Arial,sans-serif;color:#0E1A2B">
<div style="max-width:900px;margin:30px auto;padding:28px;background:#fff;border-radius:14px;border:1px solid #e3dfeb;overflow-x:auto">
<h1 style="margin:0 0 6px;color:#2556E8;font-size:1.5rem">Partner referrals</h1>
<p style="margin:0;color:#5D5677;font-size:.9rem">Clients who signed up through a partner link. "Months" counts from the sign-up date. ${rate ? `Commission uses ${rate}% of each paying client's regular monthly price (the discounted first month is not taken into account).` : 'Add <code>&amp;rate=30</code> to the address to work out a commission at another percentage.'} Add <code>&amp;code=CODE</code> to show one partner only.</p>
${sections || '<p style="margin-top:24px">No sign-ups with a partner code yet.</p>'}
</div></body></html>`);
  } catch (err) {
    console.error('Admin referrals failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Admin: inspect (and dismiss) a client's recent leaks ----------------
// GET /api/admin/leak-debug?key=KEY&email=client@example.com[&dismiss=12,15]
// Shows source, fingerprint distance and title for the latest leaks so you can
// see WHY each was reported. dismiss= marks those ids 'dismissed' (excluded
// from reports and takedowns).
app.get('/api/admin/leak-debug', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const user = await db.getUserByEmail(String(req.query.email || '').trim());
    if (!user) return res.status(404).json({ error: 'No client with that email' });
    const ids = String(req.query.dismiss || '').split(',').map((x) => Number(x)).filter(Boolean);
    const own = new Set((await db.getAllLeaksForUser(user.id, { limit: 5000, offset: 0, includeUnapproved: true })).map((l) => l.id));
    for (const id of ids) if (own.has(id)) await db.markLeakStatus(id, 'dismissed');
    const leaks = (await db.getAllLeaksForUser(user.id, { limit: 60, offset: 0, includeUnapproved: true })).map((l) => ({
      id: l.id, status: l.status, approved: l.status === 'manual_review' ? Boolean(l.approved_at) : undefined, source: l.source, alias: l.matched_alias,
      fingerprintDistance: l.fingerprint_distance, title: l.title, snippet: l.snippet, url: l.url,
    }));
    res.json({ ok: true, dismissed: ids, leaks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------- Admin: add a client directly (e.g. a Fiverr client) ----------------
// Usage: POST https://api.sentryvo.com/api/admin/add-client?key=YOUR_ADMIN_KEY
// Body: { name, email, mobile, plan, customerType, platforms, aliases, originalLinks }
//
// Creates an account that's active IMMEDIATELY, with no Lemon Squeezy
// checkout at all — for a client who already paid you outside SentryVo
// (e.g. through a Fiverr order) and you're setting up their protection
// directly. The account gets a random, unusable password; the client
// receives a welcome email with a link to set their own real password —
// you never see or handle their actual password yourself.
app.post('/api/admin/add-client', async (req, res) => {
  if (!checkAdminKey(req, res)) return;
  try {
    const { name, email, mobile, plan, platforms, aliases, originalLinks } = req.body || {};
    const customerType = cleanCustomerType(req.body?.customerType);

    if (!name || !email || !plan) {
      return res.status(400).json({ error: 'name, email and plan are required' });
    }
    if (!plans.ADMIN_PLANS.includes(plan)) {
      return res.status(400).json({ error: `plan must be one of: ${plans.ADMIN_PLANS.join(', ')}` });
    }
    if (!customerType) {
      return res.status(400).json({ error: 'Choose what the client protects: course_ebook, photo_art or other_digital' });
    }
    const productTerms = cleanTerms(req.body?.products);
    const nameTerms = cleanTerms(aliases);
    if (!productTerms.length && !nameTerms.length) nameTerms.push(String(name).trim());
    if (!termsWithinPlan(res, plan, productTerms, nameTerms)) return;

    const existing = await db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    // Where they sell (optional, for reference).
    const platformList = cleanSellingPlatforms(platforms);
    const officialLinks = officialLinksOrError(res, originalLinks, { required: false });
    if (!officialLinks) return;

    // Random, unusable password — the client sets their own real one via
    // the welcome email below. Nobody (including the admin) ever knows
    // this placeholder value.
    const randomPassword = crypto.randomBytes(24).toString('hex');
    const passwordHash = bcrypt.hashSync(randomPassword, 10);

    const userId = await db.createUser({
      name,
      email,
      mobile: mobile || '',
      passwordHash,
      plan,
      platforms: platformList.join(','),
      checkoutRef: null,
      source: 'fiverr',
      status: 'active', // active immediately — no checkout webhook needed
      customerType,
    });

    await db.addAliases(userId, productTerms, 'product');
    await db.addAliases(userId, nameTerms, 'name');

    await db.addOriginalLinks(userId, officialLinks);

    // Send the client a real, working "set your password" link — reuses
    // the same token mechanism as the forgot-password flow.
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + RESET_TOKEN_DURATION_MS);
    await db.createPasswordResetToken(token, userId, expiresAt);
    const siteUrl = process.env.SENTRYVO_SITE_URL || 'https://www.sentryvo.com';
    const resetUrl = `${siteUrl}/reset-password.html?token=${token}`;

    const { sendWelcomeSetPasswordEmail } = require('./emailReport');
    await sendWelcomeSetPasswordEmail(email, resetUrl, name);

    res.json({ ok: true, userId, message: `${name} added and active — a welcome email with a password-setup link was sent to ${email}` });
  } catch (err) {
    console.error('Admin add-client error:', err.message);
    res.status(500).json({ error: 'Could not create the client account. Please try again shortly.' });
  }
});

const PORT = process.env.PORT || 4242;

// Wait for the database schema to be ready before accepting traffic —
// avoids a race where the first request hits before tables exist.
db.ready
  .then(() => {
    app.listen(PORT, () => {
      console.log(`SentryVo server listening on port ${PORT}`);
      startDailyScanCron();
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database schema — check DATABASE_URL:', err.message);
    process.exit(1);
  });
