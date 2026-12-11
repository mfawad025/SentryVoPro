/**
 * Ending service to an account, with notice (SPEC rule 8: existing adult
 * clients are ended with notice, never deleted without warning).
 *
 *   1. The admin marks the account "ending" with an end date (default
 *      END_NOTICE_DAYS = 30 days) and a reason. The customer gets a notice
 *      email with the date and a link to download their data.
 *   2. Until that date nothing changes: scanning, takedown notices, Google
 *      requests, reports and results emails carry on.
 *   3. At the first hourly check after the date, the account is set to
 *      'cancelled' (an agency's creators too). Nothing is deleted: the
 *      customer can still log in and download their data.
 *
 * Billing is not cancelled automatically: the admin cancels the
 * subscription in the payment provider's dashboard so the customer is not
 * charged again (the admin endpoint's reply says so). A payment webhook
 * never brings an ended account back (billing.js).
 */
const nodemailer = require('nodemailer');
const db = require('./db');

const END_NOTICE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const REASONS = {
  adult_content: 'SentryVo now protects digital products (courses, ebooks, photography, art and other digital work) and no longer offers its service for adult content.',
  other: null,
};

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function siteUrl() {
  return (process.env.SENTRYVO_SITE_URL || 'https://www.sentryvo.com').replace(/\/$/, '');
}

function longDate(d) {
  return new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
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

function buildNoticeEmail(user, { reasonKey, note }) {
  const date = longDate(user.ending_at);
  const why = REASONS[reasonKey] || 'We are ending the SentryVo service for your account.';
  const dash = `${siteUrl()}/dashboard.html`;
  const lines = [
    `Hi ${user.name},`,
    ``,
    `${why} Because of this, your SentryVo service will end on ${date}.`,
    ``,
    `Until then nothing changes: we keep scanning, sending takedown notices and Google removal requests, and you keep getting your reports.`,
    ``,
    `After ${date}:`,
    `- Scanning and new takedown notices stop.`,
    `- Your subscription is cancelled, so you will not be charged again.`,
    `- Your data is not deleted straight away. You can log in and download everything (all links found, their status and the notices sent) from your dashboard: ${dash} (Brand Profile > Download your data).`,
    ...(note ? [``, note] : []),
    ``,
    `If you have any questions, just reply to this email.`,
    ``,
    `SentryVo`,
  ];
  const text = lines.join('\n');
  const html = `<div style="font-family:Arial,sans-serif;color:#0E1A2B;max-width:560px;line-height:1.5;font-size:14px;">${lines
    .map((l) => (l ? `<p style="margin:0 0 4px;">${esc(l).replace(esc(dash), `<a href="${esc(dash)}">${esc(dash)}</a>`)}</p>` : '<br>'))
    .join('')}</div>`;
  return { subject: `Your SentryVo service ends on ${date}`, text, html };
}

/**
 * Marks the account to end in `days` days and emails the notice.
 * Returns { user, noticeSent, noticeError }.
 */
async function startEnding(user, { days = END_NOTICE_DAYS, reasonKey = 'adult_content', note = null } = {}) {
  const n = Math.max(1, Math.min(365, Math.round(Number(days) || END_NOTICE_DAYS)));
  const endingAt = new Date(Date.now() + n * DAY_MS);
  const updated = await db.setEnding(user.id, endingAt.toISOString(), reasonKey);
  let noticeSent = false;
  let noticeError = null;
  try {
    const mailer = getMailer();
    if (!mailer) throw new Error('SMTP is not configured — the notice email was not sent');
    const { subject, text, html } = buildNoticeEmail(updated, { reasonKey, note });
    await mailer.sendMail({ from: process.env.REPORT_FROM_EMAIL, to: updated.email, subject, text, html });
    await db.markEndingNoticeSent(updated.id);
    noticeSent = true;
  } catch (err) {
    noticeError = err.message;
    console.error(`Ending notice to ${updated.email} failed:`, err.message);
  }
  return { user: await db.getUserById(updated.id), noticeSent, noticeError };
}

// From the hourly check, before scanning: accounts whose end date passed.
async function endDueAccounts() {
  let ended = 0;
  for (const user of await db.getEndingDue()) {
    try {
      await db.endAccount(user);
      ended++;
      console.log(`Service ended for ${user.email} (end date ${new Date(user.ending_at).toISOString()}, reason ${user.ending_reason || '-'})`);
    } catch (err) {
      console.error(`Could not end service for ${user.email}:`, err.message);
    }
  }
  return ended;
}

/**
 * Everything SentryVo holds about the customer's monitoring, for them to
 * keep: account details, names and titles, official pages, every link
 * found with its status, and every takedown notice sent. Password and
 * session data are left out.
 */
async function buildExport(user) {
  const leaks = await db.getAllLeaksForUser(user.id, { limit: 100000, offset: 0 });
  return {
    exportedAt: new Date().toISOString(),
    account: {
      name: user.name, email: user.email, plan: user.plan, status: user.status,
      customerType: user.customer_type || null, createdAt: user.created_at,
      serviceEndsAt: user.ending_at || null, serviceEndedAt: user.ended_at || null,
    },
    namesAndTitles: await db.getAliasesWithKind(user.id),
    officialPages: await db.getOriginalLinksForUser(user.id),
    links: leaks.map((l) => ({
      id: l.id, url: l.url, title: l.title, matchedName: l.matched_alias, source: l.source, status: l.status,
      foundAt: l.found_at, reportedAt: l.reported_at, reports: l.report_count, removedAt: l.removed_at,
      googleRequestedAt: l.google_last_requested_at || null, googleStatus: l.google_index_status || null,
    })),
    noticesSent: (await db.getLeakNoticesForUser(user.id)).map((n) => ({ linkId: n.leak_id, level: n.level, sentTo: n.recipient, sentAt: n.sent_at })),
  };
}

module.exports = { END_NOTICE_DAYS, REASONS, buildNoticeEmail, startEnding, endDueAccounts, buildExport };
