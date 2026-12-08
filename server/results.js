/**
 * Results email: a plain summary per customer of what happened to their
 * links over the last period — found, notices sent, Google removal
 * requests, removed, still online — and what happens next. No promises:
 * each host decides whether to act.
 *
 * Sent every 30 days (Starter and older plans) or 7 days (Pro, Studio) per
 * active customer (plans.js resultsDays), at the first
 * hourly check from REPORT_HOUR local time; the first one 30 days after the
 * account was created. Agency owners are not monitored themselves and get
 * none (their creators each get their own).
 */
const nodemailer = require('nodemailer');
const db = require('./db');
const { localTime, REPORT_HOUR } = require('./constants');
const { planFor } = require('./plans');

const RESULTS_EMAIL_DAYS = Math.max(1, Number(process.env.RESULTS_EMAIL_DAYS || 30));
const DAY_MS = 24 * 60 * 60 * 1000;

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Monthly, or weekly on Pro and Studio (plans.js resultsDays). The
// RESULTS_EMAIL_DAYS env var, if set, overrides every plan.
function resultsEveryDays(user) {
  return process.env.RESULTS_EMAIL_DAYS ? RESULTS_EMAIL_DAYS : planFor(user).resultsDays;
}

function isResultsEmailDue(user, now = Date.now()) {
  if (user.status !== 'active' || user.role === 'agency_owner') return false;
  const last = user.last_results_email_at || user.created_at;
  if (!last || now - new Date(last).getTime() < resultsEveryDays(user) * DAY_MS) return false;
  return localTime(new Date(now)).hour >= REPORT_HOUR;
}

function periodStart(user) {
  return new Date(user.last_results_email_at || user.created_at || Date.now() - resultsEveryDays(user) * DAY_MS).toISOString();
}

function buildResultsEmail(user, stats, since) {
  const from = new Date(since).toISOString().slice(0, 10);
  const to = new Date().toISOString().slice(0, 10);
  const rows = [
    ['Links found', stats.found, 'New copies of your work found in this period.'],
    ['Takedown notices sent', stats.notices, 'Sent to the site, and for links still online, to the hosting provider or registrar.'],
    ['Google removal requests', stats.googleRequested, stats.notInGoogle ? `${stats.notInGoogle} page(s) checked and no longer in Google.` : 'Pages asked to be removed from Google search results.'],
    ['Removed', stats.removed, 'Pages confirmed gone (the page no longer exists).'],
    ['Still online', stats.stillOnline, 'All your links that are not confirmed removed yet, as of today.'],
  ];
  const site = (process.env.SENTRYVO_SITE_URL || 'https://www.sentryvo.com').replace(/\/$/, '');

  const html = `
  <div style="background:#F4F2F8;padding:28px;font-family:Arial,sans-serif;color:#1A1530;">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;">
      <h2 style="margin:0 0 4px;color:#D82F74;">Your SentryVo results</h2>
      <p style="margin:0 0 20px;color:#5D5677;font-size:14px;">Hi ${esc(user.name)}, here is what happened to your links from ${from} to ${to}.</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">${rows.map(([label, n, note]) => `
        <tr><td style="padding:10px 0;border-bottom:1px solid #eee;vertical-align:top;"><strong>${esc(label)}</strong><br><span style="color:#857E9E;font-size:12px;">${esc(note)}</span></td>
        <td style="padding:10px 0;border-bottom:1px solid #eee;text-align:right;font-size:22px;font-weight:bold;vertical-align:top;">${n}</td></tr>`).join('')}
      </table>
      <h3 style="margin:24px 0 6px;font-size:15px;">What happens next</h3>
      <ul style="margin:0;padding-left:18px;color:#3d3655;font-size:14px;line-height:1.5;">
        <li>We keep scanning for new copies on your plan's schedule.</li>
        <li>Links that are still online get another notice every 7 days (up to 8 per link), moving up to the hosting provider and the domain registrar when the site does not respond.</li>
        <li>Pages that Google still lists are submitted for removal again.</li>
        <li>Each site, host and Google decide for themselves whether to act, so we can't promise every link will come down. You can see the status of every link in your dashboard.</li>
      </ul>
      <p style="margin:24px 0 0;"><a href="${esc(site)}/dashboard.html" style="background:#D82F74;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:bold;font-size:14px;">Open your dashboard</a></p>
    </div>
  </div>`;

  const text = [
    `Your SentryVo results, ${from} to ${to}`,
    ``,
    ...rows.map(([label, n]) => `${label}: ${n}`),
    ``,
    `What happens next:`,
    `- We keep scanning for new copies on your plan's schedule.`,
    `- Links still online get another notice every 7 days (up to 8 per link), moving up to the hosting provider and the domain registrar when the site does not respond.`,
    `- Pages Google still lists are submitted for removal again.`,
    `- Each site, host and Google decide for themselves whether to act, so we can't promise every link will come down.`,
    ``,
    `Your dashboard: ${site}/dashboard.html`,
  ].join('\n');

  return { subject: `Your SentryVo results: ${stats.removed} removed, ${stats.stillOnline} still online`, html, text };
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

async function sendResultsEmail(user) {
  const mailer = getMailer();
  if (!mailer) throw new Error('SMTP is not configured — no results email was sent');
  const since = periodStart(user);
  const stats = await db.getResultsStats(user.id, since);
  const { subject, html, text } = buildResultsEmail(user, stats, since);
  await mailer.sendMail({ from: process.env.REPORT_FROM_EMAIL, to: user.email, subject, html, text });
  await db.markResultsEmailSent(user.id);
  return stats;
}

// From the hourly check: every active customer whose results email is due.
async function sendResultsEmailsIfDue() {
  let sent = 0;
  for (const user of await db.getActiveUsers()) {
    if (!isResultsEmailDue(user)) continue;
    try {
      await sendResultsEmail(user);
      sent++;
    } catch (err) {
      console.error(`Results email failed for ${user.email}:`, err.message);
    }
  }
  if (sent) console.log(`Results emails sent: ${sent}.`);
  return sent;
}

module.exports = { RESULTS_EMAIL_DAYS, isResultsEmailDue, buildResultsEmail, sendResultsEmail, sendResultsEmailsIfDue };
