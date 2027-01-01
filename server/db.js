/**
 * SentryVo database layer — Postgres (via `pg`), designed for Neon's free
 * tier but works with any standard Postgres connection string.
 *
 * IMPORTANT CHANGE FROM THE OLD SQLITE VERSION: every function here now
 * returns a Promise. Anywhere the old code called `db.getUserByEmail(x)`
 * synchronously, it must now be `await db.getUserByEmail(x)`. This ripples
 * through index.js, scanner.js, and anywhere else that touches the
 * database — see those files for the corresponding `await` additions.
 *
 * Set DATABASE_URL in your .env to the connection string Neon gives you,
 * e.g. postgresql://user:pass@host/dbname?sslmode=require
 */
require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Neon requires SSL; this accepts their cert chain
});

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      mobile TEXT,
      password_hash TEXT,
      plan TEXT NOT NULL,
      platforms TEXT,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      checkout_ref TEXT,
      ls_subscription_id TEXT,
      report_frequency_days INTEGER NOT NULL DEFAULT 3,
      last_report_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Agency support: an agency is a billing/roster container. The agency
    -- OWNER is just a normal row in users (role='agency_owner') — this
    -- means registration, Lemon Squeezy checkout, and the webhook
    -- activation logic all work completely unchanged for the owner. Each
    -- creator on the roster is ALSO a normal users row (role='agency_member'),
    -- linked via agency_id — so they log in and see their own dashboard
    -- exactly like an individual subscriber always has, no special cases
    -- needed in the existing dashboard/scan code.
    CREATE TABLE IF NOT EXISTS agencies (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      tier TEXT NOT NULL, -- 'agency_starter' | 'agency_growth' | 'agency_enterprise'
      max_creators INTEGER, -- NULL means unlimited (Enterprise)
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS agency_id INTEGER REFERENCES agencies(id);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'individual';
    -- Tracks how the account was created — 'direct' (self-registered
    -- through Lemon Squeezy checkout, the normal flow) or 'fiverr' (added
    -- directly by the admin for a client who paid through Fiverr instead).
    -- Purely for the admin's own reference — doesn't change how the
    -- account behaves once active.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'direct';
    -- Admin-added (Fiverr) clients always get a report every day.
    UPDATE users SET report_frequency_days = 1 WHERE source = 'fiverr' AND report_frequency_days <> 1;
    -- Lemon Squeezy's own "manage your subscription" portal link — captured
    -- from the webhook payload when present (subscription events include
    -- data.attributes.urls.customer_portal). Powers the dashboard's Billing
    -- tab; older accounts activated before this existed will just have NULL
    -- here, handled gracefully on the frontend with a fallback message.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ls_customer_portal_url TEXT;
    -- role is one of: 'individual' (existing single/multi subscribers, unaffected),
    -- 'agency_owner' (manages a roster, billed via Lemon Squeezy like before),
    -- 'agency_member' (a creator added by an agency owner, no separate billing)

    CREATE TABLE IF NOT EXISTS aliases (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      alias TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS original_links (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      added_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS leaks (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      title TEXT,
      source TEXT,
      matched_alias TEXT,
      platform_hint TEXT,
      hosting_provider TEXT,
      status TEXT NOT NULL DEFAULT 'found',
      found_at TIMESTAMPTZ DEFAULT NOW(),
      reported_at TIMESTAMPTZ,
      removed_at TIMESTAMPTZ,
      UNIQUE(user_id, url)
    );

    -- Tracks whether a leak needing manual action (major-platform or
    -- Google Images) has already been included in an admin digest email —
    -- without this, the same still-open item would get re-sent every
    -- single day forever. NULL means "not yet surfaced to the admin."
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS admin_digest_sent_at TIMESTAMPTZ;
    -- How many takedown notices have been sent for this link (the weekly
    -- re-report adds one each time). Links reported before this existed count as 1.
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS report_count INTEGER NOT NULL DEFAULT 0;
    UPDATE leaks SET report_count = 1 WHERE status IN ('reported', 'removed') AND report_count = 0 AND reported_at IS NOT NULL;

    -- Google's result snippet, kept so a leak can be re-checked for alias
    -- relevance later. Leaks that fail that check get status 'dismissed'
    -- and are excluded from reports, dashboards and takedown notices.
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS snippet TEXT;

    -- Set when an image found online matched one of the client's original
    -- photos by content fingerprint (value = number of differing bits out of
    -- 64; lower is closer). Such leaks are verified by the image itself, so
    -- they are exempt from the alias-in-text relevance check.
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS fingerprint_distance INTEGER;

    -- When this leak's page was exported and submitted to Google's removal
    -- (delisting) form, so the next export only contains new links.
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS google_submitted_at TIMESTAMPTZ;
    -- Google removal tracking. google_submitted_at is cleared by the weekly
    -- repeat; these keep the history: when removal was last requested from
    -- Google, how many times, and the last check (a Serper search, 7 days
    -- after the request) of whether Google still lists the page:
    -- google_index_status 'in_google' | 'not_in_google' (NULL = not checked).
    -- Escalation ladder (escalation.js): the level of the last notice
    -- (site / host / cdn / registrar), and a web-form step (Cloudflare) the
    -- admin has to submit by hand, listed once in the daily email.
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS escalation_level TEXT;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS escalation_form TEXT;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS escalation_form_provider TEXT;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS escalation_form_listed_at TIMESTAMPTZ;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS google_last_requested_at TIMESTAMPTZ;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS google_request_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS google_index_status TEXT;
    ALTER TABLE leaks ADD COLUMN IF NOT EXISTS google_checked_at TIMESTAMPTZ;
    -- Requests made before the history columns existed.
    UPDATE leaks SET google_last_requested_at = google_submitted_at, google_request_count = GREATEST(google_request_count, 1)
      WHERE google_submitted_at IS NOT NULL AND google_last_requested_at IS NULL;

    -- Perceptual hashes of a client's ORIGINAL photos (never the images
    -- themselves). Used to recognise re-uploads of the same photo.
    CREATE TABLE IF NOT EXISTS content_fingerprints (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      added_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, hash)
    );

    CREATE TABLE IF NOT EXISTS reports_sent (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sent_at TIMESTAMPTZ DEFAULT NOW(),
      new_leaks_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );

    -- Forgot-password flow: a short-lived, single-use token emailed to the
    -- account holder. Separate from sessions on purpose — a reset token
    -- proves "I clicked the email link," not "I'm currently logged in," and
    -- expires much sooner (1 hour vs 30 days).
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );

    -- Manually-verified domain -> email lookup for takedown notices. Checked
    -- FIRST, before the page-scrape or RDAP fallbacks in scanner.js — these
    -- are human-confirmed working contacts, more trustworthy than anything
    -- a script could infer automatically. Manageable via the
    -- /api/admin/site-emails/* endpoints in index.js.
    CREATE TABLE IF NOT EXISTS site_contact_emails (
      domain TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- A "+" typed in a web address turns into a space, so entries added that
    -- way lost it ("name dmca@gmail.com"). An email never contains a space,
    -- so put the "+" back.
    UPDATE site_contact_emails SET email = regexp_replace(btrim(email), '\s+', '+', 'g') WHERE email ~ '\s';

    -- One free homepage scan per visitor, for life. visitor_hash is a
    -- salted SHA-256 of the visitor's IP address (see index.js) — the raw
    -- IP is never stored.
    -- Scan scheduling: the cron checks every hour and scans each client
    -- whose plan interval has passed since last_scan_at (see scanner.js).
    -- last_lens_at limits the reverse image search to once a day.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_scan_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_lens_at TIMESTAMPTZ;
    -- Lemon Squeezy's own subscription status ('active', 'cancelled',
    -- 'past_due', 'expired', ...) and, for a cancelled subscription, the
    -- date its paid period ends. users.status is what the scanner obeys.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ls_subscription_status TEXT;
    -- Sales partner (Lemon Squeezy affiliate) code the client signed up with.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;
    -- What the customer protects (constants.js CUSTOMER_TYPES); NULL for
    -- accounts created before customer types existed.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_type TEXT;
    -- When the customer confirmed at signup that their content is not
    -- adult content (SentryVo does not serve adult content).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS content_attested_at TIMESTAMPTZ;
    -- When the last results email (monthly summary, see results.js) went out.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_results_email_at TIMESTAMPTZ;
    -- What a monitored term is, for plan limits (plans.js): 'product' (a
    -- product or course title) or 'name' (name, brand name, username).
    ALTER TABLE aliases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'name';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_ends_at TIMESTAMPTZ;

    -- Public URLs of a client's own photos, searched with Google Lens to
    -- find re-uploads that don't mention their name. Only the URL is kept.
    CREATE TABLE IF NOT EXISTS reference_images (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (user_id, url)
    );

    CREATE TABLE IF NOT EXISTS free_scans (
      visitor_hash TEXT PRIMARY KEY,
      alias TEXT,
      scanned_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Prospect outreach (admin only): creators who are NOT clients, found
    -- by the admin, scanned for public leaks of their name, and contacted
    -- only through a business email they published themselves, after the
    -- admin approves each email. See outreach.js.
    CREATE TABLE IF NOT EXISTS prospects (
      id SERIAL PRIMARY KEY,
      handle TEXT NOT NULL,
      aliases TEXT NOT NULL,
      source_url TEXT,
      region TEXT NOT NULL DEFAULT 'unknown',
      status TEXT NOT NULL DEFAULT 'new',
      match_count INTEGER NOT NULL DEFAULT 0,
      contact_email TEXT,
      contact_source TEXT,
      own_links TEXT,
      notes TEXT,
      draft_subject TEXT,
      draft_body TEXT,
      scanned_at TIMESTAMPTZ,
      approved_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      followup_sent_at TIMESTAMPTZ,
      replied_at TIMESTAMPTZ,
      signed_up_user_id INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- What a prospect scan found. Never used for takedowns, Google or any
    -- report to a website: only counted and summarised in the outreach email.
    CREATE TABLE IF NOT EXISTS prospect_results (
      id SERIAL PRIMARY KEY,
      prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      title TEXT,
      site TEXT,
      found_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (prospect_id, url)
    );
    -- Every outreach email sent (first contact or follow-up).
    CREATE TABLE IF NOT EXISTS prospect_emails (
      id SERIAL PRIMARY KEY,
      prospect_id INTEGER REFERENCES prospects(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      to_email TEXT NOT NULL,
      subject TEXT,
      body TEXT,
      sent_at TIMESTAMPTZ DEFAULT NOW()
    );
    -- Addresses that opted out: never contacted again. Kept forever.
    CREATE TABLE IF NOT EXISTS email_blocklist (
      email TEXT PRIMARY KEY,
      reason TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Every takedown notice sent, per link: level and recipient.
    CREATE TABLE IF NOT EXISTS leak_notices (
      id SERIAL PRIMARY KEY,
      leak_id INTEGER NOT NULL REFERENCES leaks(id) ON DELETE CASCADE,
      level TEXT NOT NULL,
      recipient TEXT NOT NULL,
      sent_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS leak_notices_leak_idx ON leak_notices (leak_id);

    -- Free scan email signup: what the visitor's scan found (so the signup
    -- uses the server's own results, never ones sent by the browser), and
    -- when a prospect gave consent to be contacted.
    -- Who bills this account (billing.js): NULL = Lemon Squeezy (every
    -- account from before the payment module), 'paddle' or 'polar'. The ls_*
    -- subscription columns hold that provider's subscription id and status.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_provider TEXT;

    -- Ending service (endservice.js): the admin marked the account to end on
    -- ending_at (e.g. adult content, which SentryVo no longer serves).
    -- Scanning and reports continue until then; then status = 'cancelled'.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ending_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ending_reason TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ending_notice_sent_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;

    ALTER TABLE free_scans ADD COLUMN IF NOT EXISTS results TEXT;
    ALTER TABLE free_scans ADD COLUMN IF NOT EXISTS prospect_id INTEGER;
    ALTER TABLE prospects ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;

    -- Free brand check requests from free-brand-check.html: a brand asks
    -- for a manual check of marketplaces and social media. One open
    -- request per brand + email; the admin works through them by hand.
    CREATE TABLE IF NOT EXISTS brand_checks (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      brand TEXT NOT NULL,
      website TEXT,
      products TEXT,
      channels TEXT,
      trademark TEXT,
      notes TEXT,
      visitor_hash TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      consent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    -- 'scan' (free scan report, prepared by hand) or 'demo' (demo request).
    ALTER TABLE brand_checks ADD COLUMN IF NOT EXISTS request_type TEXT NOT NULL DEFAULT 'scan';
    ALTER TABLE brand_checks ADD COLUMN IF NOT EXISTS contact_time TEXT;

    -- Website chat (chat.js). status: open (the AI is answering),
    -- needs_reply (waiting for the owner), answered (owner replied), closed.
    -- The visitor's browser holds the token; only its hash is stored.
    CREATE TABLE IF NOT EXISTS chats (
      id SERIAL PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT,
      email TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      summary TEXT,
      suggested_reply TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages (chat_id, id);
    -- AI answers used per day, for the daily cap.
    CREATE TABLE IF NOT EXISTS chat_usage (
      day DATE PRIMARY KEY,
      replies INTEGER NOT NULL DEFAULT 0
    );

    -- Small key/value store for scheduler state that must survive restarts
    -- (e.g. the day the admin's daily email was last sent).
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Big-platform links (status 'manual_review') are shown to the client only
  // after the admin approves them from the daily digest; approved_at is that
  // moment. The first time this column is added, links the client could
  // already see are marked approved so nothing they saw disappears.
  const hadApproval = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'leaks' AND column_name = 'approved_at'`
  );
  await pool.query(`ALTER TABLE leaks ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
  if (!hadApproval.rows.length) {
    await pool.query(`UPDATE leaks SET approved_at = found_at WHERE status = 'manual_review'`);
  }
}

// What the client sees (reports, dashboard, counts): everything except
// dismissed links and big-platform links still waiting for approval.
const CLIENT_VISIBLE = `status <> 'dismissed' AND NOT (status = 'manual_review' AND approved_at IS NULL)`;

// Run once at startup; index.js awaits this before accepting requests.
const ready = initSchema();

// ---------- Agencies ----------
const AGENCY_TIER_LIMITS = {
  agency_starter: 5,
  agency_growth: 15,
  agency_enterprise: null, // unlimited
};

async function createAgency({ name, tier }) {
  const maxCreators = AGENCY_TIER_LIMITS[tier] ?? null;
  const result = await pool.query(
    `INSERT INTO agencies (name, tier, max_creators) VALUES ($1, $2, $3) RETURNING id`,
    [name, tier, maxCreators]
  );
  return result.rows[0].id;
}

async function getAgencyById(id) {
  const result = await pool.query(`SELECT * FROM agencies WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function getAgencyOwner(agencyId) {
  const result = await pool.query(
    `SELECT * FROM users WHERE agency_id = $1 AND role = 'agency_owner'`,
    [agencyId]
  );
  return result.rows[0] || null;
}

async function getAgencyMembers(agencyId) {
  const result = await pool.query(
    `SELECT * FROM users WHERE agency_id = $1 AND role = 'agency_member' ORDER BY created_at ASC`,
    [agencyId]
  );
  return result.rows;
}

async function countAgencyMembers(agencyId) {
  const result = await pool.query(
    `SELECT COUNT(*) AS count FROM users WHERE agency_id = $1 AND role = 'agency_member'`,
    [agencyId]
  );
  return Number(result.rows[0].count);
}

// ---------- Users ----------
async function createUser({ name, email, mobile, passwordHash, plan, platforms, checkoutRef, agencyId = null, role = 'individual', source = 'direct', status = null, customerType = null, contentAttested = false }) {
  // Report cadence comes from the plan (plans.js); admin-added (Fiverr) clients get daily reports.
  const reportFrequencyDays = source === 'fiverr' ? 1 : require('./plans').planFor(plan).reportDays;
  // Explicit status wins if given (used for admin-added Fiverr clients, who
  // are active immediately with no Lemon Squeezy checkout at all) —
  // otherwise falls back to the existing rule: agency members are active
  // immediately since the agency already pays, everyone else starts
  // pending_payment until their checkout webhook fires.
  const resolvedStatus = status || (role === 'agency_member' ? 'active' : 'pending_payment');
  const result = await pool.query(
    `INSERT INTO users (name, email, mobile, password_hash, plan, platforms, checkout_ref, report_frequency_days, status, agency_id, role, source, customer_type, content_attested_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CASE WHEN $14::boolean THEN NOW() END)
     RETURNING id`,
    [name, String(email || '').trim().toLowerCase(), mobile, passwordHash, plan, platforms, checkoutRef, reportFrequencyDays, resolvedStatus, agencyId, role, source, customerType, contentAttested]
  );
  return result.rows[0].id;
}

async function setUserActiveByCheckoutRef(checkoutRef, lsSubscriptionId) {
  await pool.query(
    `UPDATE users SET status = 'active', ls_subscription_id = COALESCE($1, ls_subscription_id) WHERE checkout_ref = $2`,
    [lsSubscriptionId || null, checkoutRef]
  );
}

async function setUserCheckoutRef(userId, checkoutRef) {
  await pool.query(`UPDATE users SET checkout_ref = $1 WHERE id = $2`, [checkoutRef, userId]);
}

async function getUserByCheckoutRef(checkoutRef) {
  const result = await pool.query(`SELECT * FROM users WHERE checkout_ref = $1`, [checkoutRef]);
  return result.rows[0] || null;
}

async function getUserBySubscriptionId(subscriptionId) {
  const result = await pool.query(`SELECT * FROM users WHERE ls_subscription_id = $1`, [subscriptionId]);
  return result.rows[0] || null;
}

// Applies a Lemon Squeezy subscription change to one account.
// ---------- Ending service (endservice.js) ----------
async function setEnding(userId, endingAt, reason) {
  const result = await pool.query(
    `UPDATE users SET ending_at = $2, ending_reason = $3, ended_at = NULL WHERE id = $1 RETURNING *`,
    [userId, endingAt, reason]
  );
  return result.rows[0] || null;
}

async function clearEnding(userId) {
  const result = await pool.query(
    `UPDATE users SET ending_at = NULL, ending_reason = NULL, ending_notice_sent_at = NULL WHERE id = $1 RETURNING *`,
    [userId]
  );
  return result.rows[0] || null;
}

async function markEndingNoticeSent(userId) {
  await pool.query(`UPDATE users SET ending_notice_sent_at = NOW() WHERE id = $1`, [userId]);
}

// Accounts marked to end, ended or not, soonest first (admin page).
async function getEndingUsers() {
  const result = await pool.query(
    `SELECT id, name, email, plan, status, role, agency_id, billing_provider, ending_at, ending_reason, ending_notice_sent_at, ended_at
       FROM users WHERE ending_at IS NOT NULL ORDER BY ending_at`
  );
  return result.rows;
}

async function getEndingDue() {
  const result = await pool.query(`SELECT * FROM users WHERE ending_at IS NOT NULL AND ending_at <= NOW() AND ended_at IS NULL`);
  return result.rows;
}

// The end date passed: the account (and an agency's creators) stops.
async function endAccount(user) {
  await pool.query(`UPDATE users SET status = 'cancelled', ended_at = NOW() WHERE id = $1`, [user.id]);
  if (user.role === 'agency_owner' && user.agency_id) {
    await pool.query(`UPDATE users SET status = 'cancelled' WHERE agency_id = $1 AND role = 'agency_member'`, [user.agency_id]);
  }
}

async function getLeakNoticesForUser(userId) {
  const result = await pool.query(
    `SELECT n.leak_id, n.level, n.recipient, n.sent_at FROM leak_notices n JOIN leaks l ON l.id = n.leak_id
      WHERE l.user_id = $1 ORDER BY n.sent_at`,
    [userId]
  );
  return result.rows;
}

async function setBillingProvider(userId, provider) {
  await pool.query(`UPDATE users SET billing_provider = $1 WHERE id = $2`, [provider, userId]);
}

async function setSubscriptionState(userId, { status, lsStatus, endsAt, subscriptionId }) {
  await pool.query(
    `UPDATE users
        SET status = $1,
            ls_subscription_status = $2,
            subscription_ends_at = $3,
            ls_subscription_id = COALESCE($4, ls_subscription_id)
      WHERE id = $5`,
    [status, lsStatus, endsAt || null, subscriptionId || null, userId]
  );
}

// When an agency's own subscription stops, its creators stop too; when it
// comes back, creators that were paused because of it come back with it.
async function setAgencyMembersStatus(agencyId, status) {
  const from = status === 'active' ? ['expired', 'paused'] : ['active'];
  await pool.query(
    `UPDATE users SET status = $1 WHERE agency_id = $2 AND role = 'agency_member' AND status = ANY($3::text[])`,
    [status, agencyId, from]
  );
}

async function setUserReferralCode(userId, code) {
  await pool.query(`UPDATE users SET referral_code = $1 WHERE id = $2`, [code, userId]);
}

async function markScanStarted(userId) {
  await pool.query(`UPDATE users SET last_scan_at = NOW() WHERE id = $1`, [userId]);
}

async function markLensRun(userId) {
  await pool.query(`UPDATE users SET last_lens_at = NOW() WHERE id = $1`, [userId]);
}

// ---------- Reference images (reverse image search) ----------
const MAX_REFERENCE_IMAGES_PER_USER = 30;

async function addReferenceImage(userId, url) {
  const count = await pool.query(`SELECT COUNT(*) AS n FROM reference_images WHERE user_id = $1`, [userId]);
  if (Number(count.rows[0].n) >= MAX_REFERENCE_IMAGES_PER_USER) return 'limit';
  const result = await pool.query(
    `INSERT INTO reference_images (user_id, url) VALUES ($1, $2) ON CONFLICT (user_id, url) DO NOTHING RETURNING id`,
    [userId, url]
  );
  return result.rowCount ? 'added' : 'exists';
}

async function getReferenceImages(userId) {
  const result = await pool.query(`SELECT url FROM reference_images WHERE user_id = $1 ORDER BY id ASC`, [userId]);
  return result.rows.map((r) => r.url);
}

async function clearReferenceImages(userId) {
  const result = await pool.query(`DELETE FROM reference_images WHERE user_id = $1`, [userId]);
  return result.rowCount;
}

async function getUserById(id) {
  const result = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function getActiveUsers() {
  const result = await pool.query(`SELECT * FROM users WHERE status = 'active'`);
  return result.rows;
}

async function getUserByEmail(email) {
  // Case-insensitive: "Name@Gmail.com" and "name@gmail.com" are the same
  // inbox, so they must find the same account (login, reset, sign-up check).
  const result = await pool.query(
    `SELECT * FROM users WHERE LOWER(email) = LOWER($1) ORDER BY id LIMIT 1`,
    [String(email || '').trim()]
  );
  return result.rows[0] || null;
}

async function markReportSentNow(userId) {
  await pool.query(`UPDATE users SET last_report_at = NOW() WHERE id = $1`, [userId]);
}

// A report is due on its calendar day: report_frequency_days after the last
// one, from REPORT_HOUR local time (see constants.js). Counting calendar days
// keeps reports at the same time every day; the old "24 hours after the last
// one" rule made the time drift with every scan or manual send. A report that
// is a day or more late goes out at the next check, whatever the hour.
function isReportDue(user, now = new Date()) {
  if (!user.last_report_at) return true;
  const { localTime, REPORT_HOUR } = require('./constants');
  const today = localTime(now);
  const daysSince = today.day - localTime(user.last_report_at).day;
  const every = Math.max(1, Number(user.report_frequency_days) || 1);
  if (daysSince < every) return false;
  return daysSince > every || today.hour >= REPORT_HOUR;
}

// ---------- Sessions (simple token-based auth) ----------
// ---------- Free scans (one per visitor) ----------
// Atomic claim: returns true only for the first request from this visitor,
// so two simultaneous requests can't both get a free scan.
async function claimFreeScan(visitorHash, alias) {
  const result = await pool.query(
    `INSERT INTO free_scans (visitor_hash, alias) VALUES ($1, $2)
     ON CONFLICT (visitor_hash) DO NOTHING
     RETURNING visitor_hash`,
    [visitorHash, alias]
  );
  return result.rowCount === 1;
}

// Gives the visitor their free scan back when the scan itself failed on our
// side (e.g. Serper.dev down) — they shouldn't lose it to our outage.
async function releaseFreeScan(visitorHash) {
  await pool.query(`DELETE FROM free_scans WHERE visitor_hash = $1`, [visitorHash]);
}

async function saveFreeScanResults(visitorHash, results) {
  await pool.query(`UPDATE free_scans SET results = $2 WHERE visitor_hash = $1`, [visitorHash, JSON.stringify(results)]);
}

async function getFreeScan(visitorHash) {
  const result = await pool.query(`SELECT * FROM free_scans WHERE visitor_hash = $1`, [visitorHash]);
  return result.rows[0] || null;
}

/**
 * A visitor who ran the free scan asked for their results by email: one
 * prospect per free scan (a second signup only updates the email). The
 * scan's results are copied in, and consent_at records that they asked.
 */
async function addProspectFromFreeScan(visitorHash, email) {
  const scan = await getFreeScan(visitorHash);
  if (!scan || !scan.alias) return null;
  let results = [];
  try { results = JSON.parse(scan.results || '[]'); } catch { results = []; }
  let prospect = scan.prospect_id ? await getProspect(scan.prospect_id) : null;
  const fields = {
    contact_email: email, contact_source: 'free_scan', match_count: results.length,
    scanned_at: scan.scanned_at,
  };
  if (prospect) {
    prospect = await updateProspect(prospect.id, fields);
  } else {
    prospect = await addProspect({
      handle: scan.alias, aliases: scan.alias, region: 'unknown',
      notes: `Asked for their results after a free scan on sentryvo.com (${new Date().toISOString().slice(0, 10)}).`,
    });
    prospect = await updateProspect(prospect.id, { ...fields, status: 'contact_found' });
    await pool.query(`UPDATE free_scans SET prospect_id = $2 WHERE visitor_hash = $1`, [visitorHash, prospect.id]);
    await replaceProspectResults(prospect.id, results);
  }
  await pool.query(`UPDATE prospects SET consent_at = NOW() WHERE id = $1`, [prospect.id]);
  return getProspect(prospect.id);
}

async function createSession(token, userId, expiresAt) {
  await pool.query(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`,
    [token, userId, expiresAt]
  );
}

async function getSession(token) {
  const result = await pool.query(
    `SELECT * FROM sessions WHERE token = $1 AND expires_at > NOW()`,
    [token]
  );
  return result.rows[0] || null;
}

async function deleteSession(token) {
  await pool.query(`DELETE FROM sessions WHERE token = $1`, [token]);
}

// Signs a user out everywhere, except the session in `keepToken` (if given).
// Used after a password change or reset, so an old or stolen session stops working.
async function deleteUserSessions(userId, keepToken = null) {
  await pool.query(`DELETE FROM sessions WHERE user_id = $1 AND token IS DISTINCT FROM $2`, [userId, keepToken]);
}

// ---------- Password reset tokens ----------
async function createPasswordResetToken(token, userId, expiresAt) {
  await pool.query(
    `INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)`,
    [token, userId, expiresAt]
  );
}

async function getPasswordResetToken(token) {
  const result = await pool.query(
    `SELECT * FROM password_reset_tokens WHERE token = $1 AND expires_at > NOW()`,
    [token]
  );
  return result.rows[0] || null;
}

async function deletePasswordResetToken(token) {
  await pool.query(`DELETE FROM password_reset_tokens WHERE token = $1`, [token]);
}

// ---------- Manually-verified site contact emails ----------
// Cleans an email typed or sent through a web address: a space there is a
// lost "+" (nudogram+dmca@gmail.com arrives as "nudogram dmca@gmail.com").
// Returns '' when the result is not a valid-looking email address.
function cleanSiteEmail(raw) {
  const email = String(raw || '').trim().replace(/\s+/g, '+');
  return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? email : '';
}

async function getSiteContactEmail(domain) {
  const result = await pool.query(`SELECT * FROM site_contact_emails WHERE domain = $1`, [domain]);
  const row = result.rows[0] || null;
  if (row) row.email = String(row.email).trim().replace(/\s+/g, '+');
  return row;
}

async function upsertSiteContactEmail(domain, rawEmail) {
  const email = cleanSiteEmail(rawEmail);
  if (!email) throw new Error(`"${rawEmail}" is not a valid email address`);
  await pool.query(
    `INSERT INTO site_contact_emails (domain, email, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (domain) DO UPDATE SET email = $2, updated_at = NOW()`,
    [domain, email]
  );
}

async function deleteSiteContactEmail(domain) {
  await pool.query(`DELETE FROM site_contact_emails WHERE domain = $1`, [domain]);
}

// Leak-site domains worth targeting with site: queries — the ones that have
// produced the most (non-dismissed) leaks across all clients first, then
// every domain in the verified contact list. Returns plain lowercase domains.
async function getLeakSiteDomains(limit = 100) {
  const seen = new Map();
  const fromLeaks = await pool.query(
    `SELECT d AS domain, COUNT(*)::int AS n
     FROM (
       SELECT lower(regexp_replace(substring(url from '^https?://([^/:?#]+)'), '^www[.]', '')) AS d
       FROM leaks WHERE status <> 'dismissed'
     ) t
     WHERE d IS NOT NULL
     GROUP BY d ORDER BY n DESC LIMIT $1`,
    [limit]
  );
  fromLeaks.rows.forEach((r) => r.domain && seen.set(r.domain, r.n));
  const fromContacts = await pool.query(`SELECT lower(domain) AS domain FROM site_contact_emails`);
  fromContacts.rows.forEach((r) => {
    if (r.domain && !seen.has(r.domain)) seen.set(r.domain, 0);
  });
  return Array.from(seen.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([domain]) => domain)
    .slice(0, limit);
}

async function listSiteContactEmails() {
  const result = await pool.query(`SELECT * FROM site_contact_emails ORDER BY domain ASC`);
  return result.rows.map((r) => ({ ...r, email: String(r.email).trim().replace(/\s+/g, '+') }));
}

// ---------- Aliases ----------
async function addAliases(userId, aliasList, kind = 'name') {
  const clean = aliasList.filter(Boolean);
  for (const alias of clean) {
    await pool.query(`INSERT INTO aliases (user_id, alias, kind) VALUES ($1, $2, $3)`, [userId, alias.trim(), kind === 'product' ? 'product' : 'name']);
  }
}

// [{ alias, kind }] for showing the list and counting against plan limits.
async function getAliasesWithKind(userId) {
  const result = await pool.query(`SELECT alias, kind FROM aliases WHERE user_id = $1 ORDER BY id`, [userId]);
  return result.rows;
}

async function countAliasesByKind(userId) {
  const result = await pool.query(
    `SELECT SUM(CASE WHEN kind = 'product' THEN 1 ELSE 0 END)::int AS products, SUM(CASE WHEN kind = 'product' THEN 0 ELSE 1 END)::int AS names
     FROM aliases WHERE user_id = $1`,
    [userId]
  );
  return { products: result.rows[0].products || 0, names: result.rows[0].names || 0 };
}

async function getAliasesForUser(userId) {
  const result = await pool.query(`SELECT alias FROM aliases WHERE user_id = $1`, [userId]);
  return result.rows.map((r) => r.alias);
}

// Wipes a user's existing aliases and replaces them with a fresh list — for
// fixing aliases that were entered wrong (e.g. full phrases like "kitsykat
// nude" instead of just "kitsykat"), not for routine additions. Runs inside
// a transaction so a failed insert can't leave the user with zero aliases.
async function replaceAliases(userId, aliasList) {
  const clean = [...new Set(aliasList.map((a) => a.trim()).filter(Boolean))];
  if (!clean.length) throw new Error('At least one alias is required');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM aliases WHERE user_id = $1`, [userId]);
    for (const alias of clean) {
      await client.query(`INSERT INTO aliases (user_id, alias) VALUES ($1, $2)`, [userId, alias]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return clean;
}

// ---------- Original content links (proof of ownership, NOT infringing links) ----------
async function addOriginalLinks(userId, urlList) {
  const clean = urlList.filter(Boolean);
  for (const url of clean) {
    // Skip a link the customer already has, so the list has no duplicates.
    await pool.query(
      `INSERT INTO original_links (user_id, url) SELECT $1, $2
       WHERE NOT EXISTS (SELECT 1 FROM original_links WHERE user_id = $1 AND url = $2)`,
      [userId, url.trim()]
    );
  }
}

// ---------- Content fingerprints ----------
const MAX_FINGERPRINTS_PER_USER = 300;

// `limit`: the plan's photo-fingerprint limit (plans.js); defaults to 300.
async function addFingerprint(userId, hash, limit = MAX_FINGERPRINTS_PER_USER) {
  const count = await countFingerprints(userId);
  if (limit !== null && count >= limit) return 'limit';
  const result = await pool.query(
    `INSERT INTO content_fingerprints (user_id, hash) VALUES ($1, $2)
     ON CONFLICT (user_id, hash) DO NOTHING RETURNING id`,
    [userId, hash]
  );
  return result.rows.length ? 'added' : 'duplicate';
}

async function countFingerprints(userId) {
  const result = await pool.query(`SELECT COUNT(*)::int AS n FROM content_fingerprints WHERE user_id = $1`, [userId]);
  return result.rows[0].n;
}

async function getFingerprintsForUser(userId) {
  const result = await pool.query(`SELECT hash FROM content_fingerprints WHERE user_id = $1`, [userId]);
  return result.rows.map((r) => r.hash);
}

async function clearFingerprints(userId) {
  const result = await pool.query(`DELETE FROM content_fingerprints WHERE user_id = $1`, [userId]);
  return result.rowCount;
}

// Replaces the client's whole list of official links (admin edit page).
async function replaceOriginalLinks(userId, urlList) {
  const clean = [...new Set(urlList.map((u) => String(u || '').trim()).filter(Boolean))];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM original_links WHERE user_id = $1`, [userId]);
    for (const url of clean) {
      await client.query(`INSERT INTO original_links (user_id, url) VALUES ($1, $2)`, [userId, url]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return clean;
}

async function getOriginalLinksForUser(userId) {
  const result = await pool.query(`SELECT url FROM original_links WHERE user_id = $1`, [userId]);
  return result.rows.map((r) => r.url);
}

// ---------- Leaks ----------
async function leakExists(userId, url) {
  const result = await pool.query(`SELECT 1 FROM leaks WHERE user_id = $1 AND url = $2`, [userId, url]);
  return result.rows.length > 0;
}

async function insertLeak({ userId, url, title, source, matchedAlias, snippet = null, fingerprintDistance = null }) {
  // ON CONFLICT ... DO UPDATE (a harmless no-op update) instead of DO
  // NOTHING specifically so RETURNING always gives back a row — callers
  // that need the leak's id and current status (e.g. building a
  // consolidated takedown notice, which should skip anything already
  // reported/removed in a previous scan rather than re-notifying it) get
  // both, whether this was a fresh insert or the leak already existed.
  const result = await pool.query(
    `INSERT INTO leaks (user_id, url, title, source, matched_alias, snippet, fingerprint_distance, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'found')
     ON CONFLICT (user_id, url) DO UPDATE SET url = EXCLUDED.url
     RETURNING id, status`,
    [userId, url, title, source, matchedAlias, snippet, fingerprintDistance]
  );
  return result.rows[0];
}

async function getLeaksFoundSince(userId, isoTimestamp) {
  const result = await pool.query(
    // A big-platform link approved since the last report counts as new.
    `SELECT * FROM leaks WHERE user_id = $1 AND (found_at >= $2 OR approved_at >= $2) AND ${CLIENT_VISIBLE} ORDER BY found_at DESC`,
    [userId, isoTimestamp]
  );
  return result.rows;
}

async function getLeaksByStatus(userId, status) {
  const result = await pool.query(`SELECT * FROM leaks WHERE user_id = $1 AND status = $2`, [userId, status]);
  return result.rows;
}

// includeUnapproved: admin views also list big-platform links still
// waiting for approval; the client's dashboard and reports never do.
async function getAllLeaksForUser(userId, { limit = 100, offset = 0, includeUnapproved = false } = {}) {
  const result = await pool.query(
    `SELECT * FROM leaks WHERE user_id = $1 AND ${includeUnapproved ? `status <> 'dismissed'` : CLIENT_VISIBLE} ORDER BY found_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );
  return result.rows;
}

// Leaks still worth asking Google to delist: not removed, not dismissed, and
// (unless includeSubmitted) not already exported for Google.
async function getLeaksForGoogleDelist(userId, { includeSubmitted = false } = {}) {
  const result = await pool.query(
    `SELECT id, url, title, source, snippet, found_at FROM leaks
     WHERE user_id = $1 AND status NOT IN ('removed', 'dismissed')
       AND ($2::boolean OR google_submitted_at IS NULL)
     ORDER BY found_at ASC`,
    [userId, includeSubmitted]
  );
  return result.rows;
}

async function markGoogleSubmitted(userId, leakIds) {
  if (!leakIds.length) return 0;
  const result = await pool.query(
    // A new request: remember its date and count, and forget the last
    // index check (it was about the previous request).
    `UPDATE leaks SET google_submitted_at = NOW(), google_last_requested_at = NOW(),
       google_request_count = google_request_count + 1, google_index_status = NULL, google_checked_at = NULL
     WHERE user_id = $1 AND id = ANY($2::int[])`,
    [userId, leakIds]
  );
  return result.rowCount;
}

// Puts "reported"/"removed" links on the given sites back to "found", so the
// next scan sends a fresh notice for them (to the site's current email on the
// list). Optional userId limits it to one client. Returns counts per client.
async function resetLeaksForDomains(domains, userId = null) {
  const hosts = [...new Set(domains.map((x) => String(x).trim().toLowerCase().replace(/^www\./, '')).filter(Boolean))];
  if (!hosts.length) return [];
  const pattern = '^https?://([^/]*\\.)?(' + hosts.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(/|$|\\?)';
  const params = [pattern];
  let where = `status IN ('reported','removed') AND url ~* $1`;
  if (userId) { params.push(userId); where += ` AND user_id = $2`; }
  const result = await pool.query(
    `UPDATE leaks SET status = 'found', reported_at = NULL, removed_at = NULL WHERE ${where} RETURNING user_id`,
    params
  );
  const counts = new Map();
  for (const r of result.rows) counts.set(r.user_id, (counts.get(r.user_id) || 0) + 1);
  return [...counts.entries()].map(([user, links]) => ({ userId: user, links }));
}

async function markLeakStatus(id, status) {
  const column = status === 'reported' ? 'reported_at' : status === 'removed' ? 'removed_at' : null;
  if (column) {
    const count = status === 'reported' ? ', report_count = report_count + 1' : '';
    await pool.query(`UPDATE leaks SET status = $1, ${column} = NOW()${count} WHERE id = $2`, [status, id]);
  } else {
    await pool.query(`UPDATE leaks SET status = $1 WHERE id = $2`, [status, id]);
  }
}

// Weekly re-report: links reported `days` or more ago that are still there,
// and have had fewer than `maxReports` notices. Oldest first, in batches.
async function getStaleReportedLeaks(userId, days, maxReports, limit = 100) {
  const result = await pool.query(
    `SELECT * FROM leaks
     WHERE user_id = $1 AND status = 'reported'
       AND reported_at < NOW() - make_interval(days => $2::int)
       AND report_count < $3
     ORDER BY reported_at ASC LIMIT $4`,
    [userId, days, maxReports, limit]
  );
  return result.rows;
}

// Back to "found" so the same scan sends a new notice. reported_at stays
// until the new notice goes out (then it is set to now).
async function requeueLeak(id) {
  await pool.query(`UPDATE leaks SET status = 'found' WHERE id = $1 AND status = 'reported'`, [id]);
}

// Google weekly repeat: links already put in the admin's digest `days` or
// more ago that are still there. Putting them back in the digest queue also
// clears "submitted to Google".
async function getStaleDigestLeaks(userId, days, limit = 100) {
  const result = await pool.query(
    `SELECT * FROM leaks
     WHERE user_id = $1 AND status NOT IN ('removed', 'dismissed')
       AND source IN ('serper_web', 'serper_image', 'serper_lens', 'search_expand')
       AND admin_digest_sent_at IS NOT NULL
       AND admin_digest_sent_at < NOW() - make_interval(days => $2::int)
       AND (google_submitted_at IS NULL OR google_submitted_at < NOW() - make_interval(days => $2::int))
       -- links already requested from Google are handled by the index check
       AND google_last_requested_at IS NULL
     ORDER BY admin_digest_sent_at ASC LIMIT $3`,
    [userId, days, limit]
  );
  return result.rows;
}

// Links whose Google removal was requested `days` or more ago and that have
// not been checked since (or were last checked `days` or more ago).
// ---------- Escalation ladder ----------
// A notice went out for these links at `level` to `recipient`.
async function recordNotices(leakIds, level, recipient) {
  if (!leakIds.length) return;
  await pool.query(
    `INSERT INTO leak_notices (leak_id, level, recipient) SELECT unnest($1::int[]), $2, $3`,
    [leakIds, level, String(recipient).slice(0, 500)]
  );
  await pool.query(`UPDATE leaks SET escalation_level = $2 WHERE id = ANY($1::int[])`, [leakIds, level]);
}

// A web-form step (e.g. Cloudflare) reached for these links; kept until the
// admin has been shown it once.
async function setEscalationForm(leakIds, provider, formUrl) {
  if (!leakIds.length) return;
  await pool.query(
    `UPDATE leaks SET escalation_form = $2, escalation_form_provider = $3
     WHERE id = ANY($1::int[]) AND escalation_form IS NULL`,
    [leakIds, formUrl, provider]
  );
}

// Form steps not yet shown to the admin, across all active clients.
async function getPendingEscalationForms() {
  const result = await pool.query(
    `SELECT leaks.id, leaks.url, leaks.escalation_form, leaks.escalation_form_provider, users.name AS creator_name, users.email AS creator_email
     FROM leaks JOIN users ON users.id = leaks.user_id
     WHERE leaks.escalation_form IS NOT NULL AND leaks.escalation_form_listed_at IS NULL
       AND leaks.status NOT IN ('removed', 'dismissed') AND users.status = 'active'
     ORDER BY leaks.id LIMIT 200`
  );
  return result.rows;
}

async function markEscalationFormsListed(leakIds) {
  if (!leakIds.length) return;
  await pool.query(`UPDATE leaks SET escalation_form_listed_at = NOW() WHERE id = ANY($1::int[])`, [leakIds]);
}

async function getNoticesForLeaks(leakIds) {
  if (!leakIds.length) return [];
  const result = await pool.query(`SELECT * FROM leak_notices WHERE leak_id = ANY($1::int[]) ORDER BY sent_at`, [leakIds]);
  return result.rows;
}

async function getGoogleCheckDue(userId, days, limit = 30) {
  const result = await pool.query(
    `SELECT * FROM leaks
     WHERE user_id = $1 AND status <> 'dismissed'
       AND google_last_requested_at IS NOT NULL
       AND google_last_requested_at < NOW() - make_interval(days => $2::int)
       AND (google_checked_at IS NULL OR google_checked_at < NOW() - make_interval(days => $2::int))
     ORDER BY google_checked_at ASC NULLS FIRST, google_last_requested_at ASC LIMIT $3`,
    [userId, days, limit]
  );
  return result.rows;
}

async function setGoogleIndexStatus(leakId, status) {
  await pool.query(`UPDATE leaks SET google_index_status = $1, google_checked_at = NOW() WHERE id = $2`, [status, leakId]);
}

async function requeueForDigest(leakIds) {
  if (!leakIds.length) return;
  await pool.query(`UPDATE leaks SET admin_digest_sent_at = NULL, google_submitted_at = NULL WHERE id = ANY($1::int[])`, [leakIds]);
}

async function setLeakHostingProvider(id, hostingProvider) {
  if (!hostingProvider) return;
  await pool.query(`UPDATE leaks SET hosting_provider = $1 WHERE id = $2`, [hostingProvider, id]);
}

async function getLeakSummary(userId) {
  const result = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'found' THEN 1 ELSE 0 END) AS found,
       SUM(CASE WHEN status = 'reported' THEN 1 ELSE 0 END) AS reported,
       SUM(CASE WHEN status = 'removed' THEN 1 ELSE 0 END) AS removed,
       SUM(CASE WHEN report_count > 0 THEN 1 ELSE 0 END) AS links_reported,
       COALESCE(SUM(report_count), 0) AS notices_sent,
       SUM(CASE WHEN google_last_requested_at IS NOT NULL THEN 1 ELSE 0 END) AS google_requested,
       SUM(CASE WHEN google_index_status = 'not_in_google' THEN 1 ELSE 0 END) AS not_in_google,
       SUM(CASE WHEN status IN ('found', 'reported', 'manual_review') THEN 1 ELSE 0 END) AS still_online,
       SUM(CASE WHEN status = 'manual_review' THEN 1 ELSE 0 END) AS needs_platform_report
     FROM leaks WHERE user_id = $1 AND ${CLIENT_VISIBLE}`,
    [userId]
  );
  const row = result.rows[0];
  // Postgres COUNT/SUM return strings for bigint — convert to numbers for the frontend.
  // The honest dashboard's four counts: linksReported (got at least one
  // notice), googleRequested, removed (confirmed gone by the strict check)
  // and stillOnline (everything found that is not removed).
  return {
    total: Number(row.total) || 0,
    found: Number(row.found) || 0,
    reported: Number(row.reported) || 0,
    removed: Number(row.removed) || 0,
    linksReported: Number(row.links_reported) || 0,
    noticesSent: Number(row.notices_sent) || 0,
    googleRequested: Number(row.google_requested) || 0,
    notInGoogle: Number(row.not_in_google) || 0,
    stillOnline: Number(row.still_online) || 0,
    needsPlatformReport: Number(row.needs_platform_report) || 0,
  };
}

// Numbers for the results email: what happened to this customer's links
// since `sinceIso`, plus how many are still online now. Notices come from
// the notice log; before the log existed only the last notice per link has
// a date, so the larger of the two counts is used.
async function getResultsStats(userId, sinceIso) {
  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND ${CLIENT_VISIBLE} AND found_at >= $2) AS found,
       GREATEST(
         (SELECT COUNT(*) FROM leak_notices n JOIN leaks l ON l.id = n.leak_id WHERE l.user_id = $1 AND n.sent_at >= $2),
         (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND report_count > 0 AND reported_at >= $2)
       ) AS notices,
       (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND google_last_requested_at >= $2) AS google_requested,
       (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND google_index_status = 'not_in_google' AND google_checked_at >= $2) AS not_in_google,
       (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND status = 'removed' AND removed_at >= $2) AS removed,
       (SELECT COUNT(*) FROM leaks WHERE user_id = $1 AND ${CLIENT_VISIBLE} AND status IN ('found', 'reported', 'manual_review')) AS still_online`,
    [userId, sinceIso]
  );
  const r = result.rows[0];
  return {
    found: Number(r.found) || 0,
    notices: Number(r.notices) || 0,
    googleRequested: Number(r.google_requested) || 0,
    notInGoogle: Number(r.not_in_google) || 0,
    removed: Number(r.removed) || 0,
    stillOnline: Number(r.still_online) || 0,
  };
}

async function markResultsEmailSent(userId) {
  await pool.query(`UPDATE users SET last_results_email_at = NOW() WHERE id = $1`, [userId]);
}

async function logReportSent(userId, newLeaksCount) {
  await pool.query(`INSERT INTO reports_sent (user_id, new_leaks_count) VALUES ($1, $2)`, [userId, newLeaksCount]);
}

// ---------- Admin digest (consolidated manual-review items, across ALL active users) ----------
// Two categories, both "not yet surfaced" (admin_digest_sent_at IS NULL):
//   - status = 'manual_review'  -> major-platform leaks (any source)
//   - source = 'serper_image'   -> generic-site image leaks needing a
//                                  separate Google Images delisting request
// A major-platform image leak matches the first condition (status is set
// to 'manual_review' regardless of source for those), so it's correctly
// classified as a platform item, not double-counted as a Google Images
// item too — the caller distinguishes the two by checking `status` first.
async function getPendingAdminDigestLeaks({ includeSent = false } = {}) {
  // Everything the admin has to report by hand: major-platform leaks (own
  // forms) and every page/image result found through Google Search or Google
  // Images (to request delisting from Google). Raw CDN media files found by
  // page crawling are not indexed pages, so they are left out.
  const result = await pool.query(`
    SELECT leaks.*, users.name AS creator_name, users.email AS creator_email
    FROM leaks
    JOIN users ON users.id = leaks.user_id
    WHERE ($1::boolean OR leaks.admin_digest_sent_at IS NULL
           -- big-platform links waiting for approval are repeated daily until decided
           OR (leaks.status = 'manual_review' AND leaks.approved_at IS NULL))
      AND ($1::boolean = false OR leaks.google_submitted_at IS NULL)
      AND leaks.status NOT IN ('dismissed', 'removed')
      AND (leaks.status = 'manual_review' OR leaks.source IN ('serper_web', 'serper_image', 'serper_lens', 'search_expand'))
    ORDER BY leaks.found_at ASC
  `, [includeSent]);
  return result.rows;
}

// Every account that signed up with a partner's referral code (?aff=CODE),
// for the admin's referrals page.
// ---------- Prospects (outreach) ----------
const PROSPECT_FIELDS = ['handle', 'aliases', 'source_url', 'region', 'status', 'match_count', 'contact_email', 'contact_source',
  'own_links', 'notes', 'draft_subject', 'draft_body', 'scanned_at', 'approved_at', 'sent_at', 'followup_sent_at', 'replied_at', 'signed_up_user_id'];

async function addProspect({ handle, aliases, sourceUrl = null, region = 'unknown', notes = null }) {
  const result = await pool.query(
    `INSERT INTO prospects (handle, aliases, source_url, region, notes) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [handle, aliases, sourceUrl, region, notes]
  );
  return result.rows[0];
}

async function getProspect(id) {
  const result = await pool.query(`SELECT * FROM prospects WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function listProspects() {
  const result = await pool.query(`SELECT * FROM prospects ORDER BY created_at DESC LIMIT 1000`);
  return result.rows;
}

// Updates only the given columns (from PROSPECT_FIELDS).
async function updateProspect(id, fields) {
  const keys = Object.keys(fields).filter((k) => PROSPECT_FIELDS.includes(k));
  if (!keys.length) return getProspect(id);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const result = await pool.query(`UPDATE prospects SET ${sets} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => fields[k])]);
  return result.rows[0] || null;
}

async function deleteProspect(id) {
  await pool.query(`DELETE FROM prospects WHERE id = $1`, [id]);
}

async function replaceProspectResults(prospectId, results) {
  await pool.query(`DELETE FROM prospect_results WHERE prospect_id = $1`, [prospectId]);
  for (const r of results) {
    await pool.query(
      `INSERT INTO prospect_results (prospect_id, url, title, site) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [prospectId, r.url, r.title || null, r.site || null]
    );
  }
}

async function getProspectResults(prospectId) {
  const result = await pool.query(`SELECT * FROM prospect_results WHERE prospect_id = $1 ORDER BY id`, [prospectId]);
  return result.rows;
}

async function logProspectEmail({ prospectId, kind, to, subject, body }) {
  await pool.query(
    `INSERT INTO prospect_emails (prospect_id, kind, to_email, subject, body) VALUES ($1, $2, $3, $4, $5)`,
    [prospectId, kind, to, subject, body]
  );
}

// Outreach emails sent since the given moment (for the daily cap).
async function countProspectEmailsSince(isoTimestamp) {
  const result = await pool.query(`SELECT COUNT(*) AS n FROM prospect_emails WHERE sent_at >= $1`, [isoTimestamp]);
  return Number(result.rows[0].n) || 0;
}

async function isEmailBlocked(email) {
  const result = await pool.query(`SELECT 1 FROM email_blocklist WHERE email = LOWER($1)`, [email]);
  return result.rows.length > 0;
}

async function blockEmail(email, reason = 'opt-out') {
  await pool.query(`INSERT INTO email_blocklist (email, reason) VALUES (LOWER($1), $2) ON CONFLICT (email) DO NOTHING`, [email, reason]);
  await pool.query(`UPDATE prospects SET status = 'opted_out' WHERE LOWER(contact_email) = LOWER($1) AND status <> 'signed_up'`, [email]);
}

// Prospects who never signed up are deleted after `days` (their scan
// results and email text go with them; the opt-out blocklist stays).
async function deleteOldProspects(days) {
  const result = await pool.query(
    `DELETE FROM prospects WHERE status <> 'signed_up' AND created_at < NOW() - ($1 || ' days')::interval`,
    [String(days)]
  );
  await pool.query(`DELETE FROM prospect_emails WHERE prospect_id IS NULL`);
  return result.rowCount;
}

async function getReferredUsers() {
  const result = await pool.query(
    `SELECT id, name, email, plan, status, ls_subscription_status, subscription_ends_at, created_at, referral_code
     FROM users WHERE referral_code IS NOT NULL AND referral_code <> ''
     ORDER BY LOWER(referral_code), created_at ASC`
  );
  return result.rows;
}

async function getAppState(key) {
  const result = await pool.query(`SELECT value FROM app_state WHERE key = $1`, [key]);
  return result.rows[0]?.value ?? null;
}

async function setAppState(key, value) {
  await pool.query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, String(value)]
  );
}

async function countLeaksSince(userId, isoTimestamp) {
  const result = await pool.query(
    `SELECT COUNT(*) AS n FROM leaks WHERE user_id = $1 AND found_at >= $2 AND status <> 'dismissed'`,
    [userId, isoTimestamp]
  );
  return Number(result.rows[0].n) || 0;
}

async function getLeakById(id) {
  const result = await pool.query(`SELECT * FROM leaks WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

// Admin approved a big-platform link: the client sees it from now on.
async function approveLeak(id) {
  await pool.query(`UPDATE leaks SET approved_at = NOW() WHERE id = $1 AND approved_at IS NULL`, [id]);
}

async function markLeaksDigestSent(leakIds) {
  if (!leakIds.length) return;
  await pool.query(`UPDATE leaks SET admin_digest_sent_at = NOW() WHERE id = ANY($1::int[])`, [leakIds]);
}

// ---------- Admin: find and deactivate an account ----------
// Used by the emergency admin endpoints in index.js — lets you look up an
// account by alias or email through a browser, and immediately stop it
// from being included in any future scan, without needing direct database
// access or a separate admin panel.
async function findUsersByAliasOrEmail(searchTerm) {
  const result = await pool.query(
    `SELECT DISTINCT u.id, u.name, u.email, u.status, u.plan, u.platforms, u.source, u.created_at,
            array_agg(DISTINCT a.alias) AS aliases
     FROM users u
     LEFT JOIN aliases a ON a.user_id = u.id
     WHERE u.email ILIKE $1
        OR u.id IN (SELECT user_id FROM aliases WHERE alias ILIKE $1)
     GROUP BY u.id
     ORDER BY u.created_at DESC`,
    [`%${searchTerm}%`]
  );
  return result.rows;
}

async function setUserStatus(userId, status) {
  await pool.query(`UPDATE users SET status = $1 WHERE id = $2`, [status, userId]);
}

// Permanently removes a user row. Every related table (aliases,
// original_links, leaks, reports_sent, sessions) was created with
// "ON DELETE CASCADE" against users(id), so this one query also removes
// every trace of that user's data automatically — no separate cleanup
// queries needed. This is IRREVERSIBLE — there is no undo.
async function deleteUser(userId) {
  const result = await pool.query(`DELETE FROM users WHERE id = $1 RETURNING email`, [userId]);
  return result.rows[0] || null;
}

// Resets a user's password to a new one you provide. Takes an already-hashed
// password (index.js hashes it with bcrypt before calling this) — this
// function never sees or stores a plain-text password itself.
async function setUserPasswordHash(userId, passwordHash) {
  const result = await pool.query(
    `UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING email`,
    [passwordHash, userId]
  );
  return result.rows[0] || null;
}

async function setCustomerPortalUrl(userId, url) {
  await pool.query(`UPDATE users SET ls_customer_portal_url = $1 WHERE id = $2`, [url, userId]);
}


/** A free scan report or demo request. Returns null if this email already made the same kind of request for this brand. */
async function addBrandCheck(c) {
  const type = c.type === 'demo' ? 'demo' : 'scan';
  const dup = await pool.query(
    `SELECT id FROM brand_checks WHERE lower(email) = lower($1) AND lower(brand) = lower($2) AND request_type = $3 LIMIT 1`,
    [c.email, c.brand, type]
  );
  if (dup.rows.length) return null;
  const { rows } = await pool.query(
    `INSERT INTO brand_checks (name, email, brand, website, products, channels, trademark, notes, visitor_hash, request_type, contact_time)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [c.name, c.email, c.brand, c.website || null, c.products || null, c.channels || null, c.trademark || null, c.notes || null, c.visitorHash || null, type, c.contactTime || null]
  );
  return rows[0];
}

async function countBrandChecksToday(visitorHash) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM brand_checks WHERE visitor_hash = $1 AND created_at > NOW() - INTERVAL '1 day'`,
    [visitorHash]
  );
  return rows[0].n;
}

async function listBrandChecks(limit = 200) {
  const { rows } = await pool.query(`SELECT id, name, email, brand, website, products, channels, trademark, notes, status, request_type, contact_time, consent_at, created_at FROM brand_checks ORDER BY created_at DESC LIMIT $1`, [limit]);
  return rows;
}

async function setBrandCheckStatus(id, status) {
  const { rows } = await pool.query(`UPDATE brand_checks SET status = $2 WHERE id = $1 RETURNING *`, [id, status]);
  return rows[0] || null;
}

// ---------------- Website chat (chat.js) ----------------
const one = async (sql, params) => (await pool.query(sql, params)).rows[0] || null;

const createChat = (tokenHash) => one(`INSERT INTO chats (token_hash) VALUES ($1) RETURNING *`, [tokenHash]);
const getChat = (id) => one(`SELECT * FROM chats WHERE id = $1`, [id]);
const getChatByTokenHash = (tokenHash) => one(`SELECT * FROM chats WHERE token_hash = $1`, [tokenHash]);
const setChatEmail = (id, email) => pool.query(`UPDATE chats SET email = $2 WHERE id = $1`, [id, email]);
const setChatStatus = (id, status) => pool.query(`UPDATE chats SET status = $2, updated_at = NOW() WHERE id = $1`, [id, status]);
const deleteChat = (id) => pool.query(`DELETE FROM chats WHERE id = $1`, [id]);

async function addChatMessage(chatId, role, body) {
  await pool.query(`UPDATE chats SET updated_at = NOW() WHERE id = $1`, [chatId]);
  return one(`INSERT INTO chat_messages (chat_id, role, body) VALUES ($1,$2,$3) RETURNING *`, [chatId, role, body]);
}

async function listChatMessages(chatId) {
  return (await pool.query(`SELECT id, role, body, created_at FROM chat_messages WHERE chat_id = $1 ORDER BY id`, [chatId])).rows;
}

// Details left out keep what was saved before.
const setChatNeedsReply = (id, { summary = null, suggestedReply = null, name = null }) => one(
  `UPDATE chats SET status = 'needs_reply', updated_at = NOW(), summary = COALESCE($2, summary),
     suggested_reply = COALESCE($3, suggested_reply), name = COALESCE($4, name) WHERE id = $1 RETURNING *`,
  [id, summary, suggestedReply, name]
);

// Counts one AI answer for today; false when the cap is already reached.
// One statement, so two visitors at once can't both take the last one.
async function reserveChatReply(cap) {
  if (cap < 1) return false;
  return Boolean(await one(
    `INSERT INTO chat_usage (day, replies) VALUES (CURRENT_DATE, 1)
     ON CONFLICT (day) DO UPDATE SET replies = chat_usage.replies + 1 WHERE chat_usage.replies < $1 RETURNING replies`,
    [cap]
  ));
}

// The latest chats with their messages, the ones waiting for the owner first.
async function listChats(limit = 100) {
  return (await pool.query(
    `SELECT c.id, c.name, c.email, c.status, c.summary, c.suggested_reply, c.created_at, c.updated_at,
       (SELECT COALESCE(json_agg(json_build_object('role', m.role, 'text', m.body, 'at', m.created_at) ORDER BY m.id), '[]')
          FROM chat_messages m WHERE m.chat_id = c.id) AS messages
     FROM chats c ORDER BY (c.status = 'needs_reply') DESC, c.updated_at DESC LIMIT $1`, [limit]
  )).rows;
}

const chatStats = () => one(
  `SELECT COALESCE((SELECT replies FROM chat_usage WHERE day = CURRENT_DATE), 0)::int AS "answersToday",
     (SELECT COUNT(*) FROM chats WHERE created_at > NOW() - INTERVAL '7 days')::int AS "chatsThisWeek",
     (SELECT COUNT(*) FROM chats WHERE status = 'needs_reply')::int AS waiting`, []
);

// Privacy policy: chats are deleted 90 days after the last message.
const deleteOldChats = () => pool.query(`DELETE FROM chats WHERE updated_at < NOW() - INTERVAL '90 days'`);

module.exports = {
  createChat, getChat, getChatByTokenHash, setChatEmail, setChatStatus, deleteChat, addChatMessage, listChatMessages,
  setChatNeedsReply, reserveChatReply, listChats, chatStats, deleteOldChats,
  addBrandCheck,
  countBrandChecksToday,
  listBrandChecks,
  setBrandCheckStatus,
  deleteUserSessions,
  pool,
  ready,
  createUser,
  setUserActiveByCheckoutRef,
  setUserCheckoutRef,
  getUserById,
  getUserByCheckoutRef,
  getUserBySubscriptionId,
  setSubscriptionState,
  setAgencyMembersStatus,
  setUserReferralCode,
  markScanStarted,
  markLensRun,
  addReferenceImage,
  getReferenceImages,
  clearReferenceImages,
  MAX_REFERENCE_IMAGES_PER_USER,
  getActiveUsers,
  getUserByEmail,
  markReportSentNow,
  isReportDue,
  getLeakById,
  approveLeak,
  getReferredUsers,
  getAliasesWithKind,
  countAliasesByKind,
  getResultsStats,
  markResultsEmailSent,
  addProspect,
  getProspect,
  listProspects,
  updateProspect,
  deleteProspect,
  replaceProspectResults,
  getProspectResults,
  logProspectEmail,
  countProspectEmailsSince,
  isEmailBlocked,
  blockEmail,
  deleteOldProspects,
  getAppState,
  setAppState,
  countLeaksSince,
  claimFreeScan,
  setBillingProvider,
  setEnding,
  clearEnding,
  markEndingNoticeSent,
  getEndingUsers,
  getEndingDue,
  endAccount,
  getLeakNoticesForUser,
  saveFreeScanResults,
  getFreeScan,
  addProspectFromFreeScan,
  releaseFreeScan,
  createSession,
  getSession,
  deleteSession,
  createPasswordResetToken,
  getPasswordResetToken,
  deletePasswordResetToken,
  getSiteContactEmail,
  upsertSiteContactEmail,
  deleteSiteContactEmail,
  listSiteContactEmails,
  getLeakSiteDomains,
  addAliases,
  replaceAliases,
  getAliasesForUser,
  addOriginalLinks,
  getOriginalLinksForUser,
  replaceOriginalLinks,
  resetLeaksForDomains,
  getStaleReportedLeaks,
  requeueLeak,
  getStaleDigestLeaks,
  requeueForDigest,
  getGoogleCheckDue,
  setGoogleIndexStatus,
  recordNotices,
  setEscalationForm,
  getPendingEscalationForms,
  markEscalationFormsListed,
  getNoticesForLeaks,
  cleanSiteEmail,
  leakExists,
  insertLeak,
  getLeaksFoundSince,
  addFingerprint,
  countFingerprints,
  getFingerprintsForUser,
  clearFingerprints,
  MAX_FINGERPRINTS_PER_USER,
  getLeaksByStatus,
  getAllLeaksForUser,
  markLeakStatus,
  getLeaksForGoogleDelist,
  markGoogleSubmitted,
  setLeakHostingProvider,
  getLeakSummary,
  logReportSent,
  getPendingAdminDigestLeaks,
  markLeaksDigestSent,
  findUsersByAliasOrEmail,
  setUserStatus,
  deleteUser,
  setUserPasswordHash,
  setCustomerPortalUrl,
  createAgency,
  getAgencyById,
  getAgencyOwner,
  getAgencyMembers,
  countAgencyMembers,
};
