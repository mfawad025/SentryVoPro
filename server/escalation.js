/**
 * Escalation ladder for takedown notices.
 *
 * A link that is still online after a notice gets its next notice (7 days
 * later, see REREPORT_AFTER_DAYS in scanner.js, at most REREPORT_MAX) one
 * level higher:
 *
 *   1. site       the site's own contact (verified site-email list, or an
 *                 email published on the page)
 *   2. host       the hosting provider's abuse contact (RDAP of the server IP)
 *   3. cdn        when the site sits behind a CDN (Cloudflare and others,
 *                 detected from the IP owner): the CDN's abuse contact. The
 *                 real host is hidden behind a CDN, so the host step is the
 *                 CDN there. Cloudflare takes reports only on its web form:
 *                 that step is listed in the admin's daily email instead.
 *   4. registrar  the domain registrar's abuse contact (RDAP of the domain)
 *
 * Levels without a contact are skipped. After the last level, further
 * reminders go to the last level again. CDN and registrar are the
 * "advanced" levels (plan feature, see advancedEscalationAllowed).
 *
 * Major platforms are never emailed: if a lookup shows the page is served
 * by one of them, the caller sends it to manual review.
 */
const db = require('./db');
const { lookupHostingAndAbuseContacts, findSiteContactEmail } = require('./hostLookup');

const LEVELS = ['site', 'host', 'cdn', 'registrar'];
const LEVEL_LABELS = { site: 'Site', host: 'Hosting provider', cdn: 'CDN', registrar: 'Domain registrar' };

// CDNs and reverse proxies, matched on the IP owner's name from RDAP. Their
// abuse email comes from the same RDAP record; `form` is for providers that
// only accept reports on a web form.
const CDN_PROVIDERS = [
  { name: 'Cloudflare', org: /cloudflare/i, form: 'https://abuse.cloudflare.com/' },
  { name: 'Fastly', org: /fastly/i },
  { name: 'Akamai', org: /akamai/i },
  { name: 'Bunny CDN', org: /bunny ?way|bunnycdn|bunny\.net/i },
  { name: 'DDoS-Guard', org: /ddos-?guard/i },
  { name: 'StackPath', org: /stackpath|highwinds/i },
  { name: 'Gcore', org: /g-?core/i },
  { name: 'Sucuri', org: /sucuri/i },
  { name: 'Imperva', org: /imperva|incapsula/i },
  { name: 'Edgio', org: /edgecast|edgio|limelight/i },
  { name: 'Amazon CloudFront', org: /cloudfront/i },
];

// Safety net (moved from scanner.js): a page whose server or abuse contact
// belongs to a big platform is never emailed.
const BIG_PLATFORM_ORG = /reddit|twitter|\bx corp|facebook|meta platforms|instagram|tiktok|bytedance|pinterest|snap inc|tumblr|linkedin|bluesky|discord|twitch|telegram|vimeo/i;
const BIG_PLATFORM_EMAIL = /@([a-z0-9-]+\.)*(reddit|redditinc|twitter|x|fb|facebook|meta|instagram|tiktok|bytedance|pinterest|snap|tumblr|linkedin|bsky|discord|twitch|telegram|vimeo)\.(com|app|social|org|tv|me)$/i;

function detectCdn(org) {
  return CDN_PROVIDERS.find((p) => p.org.test(org || '')) || null;
}

// CDN and registrar steps: a plan feature (plans.js `escalation`; off on Starter).
function advancedEscalationAllowed(user) {
  return require('./plans').planFor(user).escalation !== false;
}

/**
 * Everyone who could receive a notice for this URL.
 * { majorPlatform, hostingOrg, site: [emails], host: {org, emails} | null,
 *   cdn: {name, org, emails, form} | null, registrar: {org, emails} | null }
 */
async function getContacts(url, { knownSiteEmail = null } = {}) {
  const out = { majorPlatform: false, hostingOrg: null, site: [], host: null, cdn: null, registrar: null };
  if (knownSiteEmail) {
    out.site = [knownSiteEmail];
  } else {
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
      const verified = await db.getSiteContactEmail(hostname);
      if (verified) out.site = [verified.email];
    } catch { /* bad URL: the lookups below fail gracefully too */ }
    if (!out.site.length) {
      const onPage = await findSiteContactEmail(url);
      if (onPage) out.site = [onPage];
    }
  }

  let lookup = { hostEmails: [], registrarEmails: [], hostingOrg: null, registrarOrg: null };
  try {
    lookup = await lookupHostingAndAbuseContacts(url);
  } catch (err) {
    console.warn(`RDAP lookup failed for ${url}:`, err.message);
  }
  out.hostingOrg = lookup.hostingOrg || lookup.registrarOrg;

  const cdn = detectCdn(lookup.hostingOrg);
  if (cdn) {
    out.cdn = { name: cdn.name, org: lookup.hostingOrg, emails: lookup.hostEmails || [], form: cdn.form || null };
  } else if (lookup.hostEmails?.length) {
    out.host = { org: lookup.hostingOrg, emails: lookup.hostEmails };
  }
  if (lookup.registrarEmails?.length) out.registrar = { org: lookup.registrarOrg, emails: lookup.registrarEmails };

  const allEmails = [...out.site, ...(out.host?.emails || []), ...(out.cdn?.emails || []), ...(out.registrar?.emails || [])];
  out.majorPlatform = BIG_PLATFORM_ORG.test(lookup.hostingOrg || '') || allEmails.some((e) => BIG_PLATFORM_EMAIL.test(e));
  return out;
}

// The steps available for this link, in ladder order.
function buildLadder(contacts, { advanced = true } = {}) {
  const ladder = [];
  if (contacts.site.length) ladder.push({ level: 'site', emails: contacts.site });
  if (contacts.host) ladder.push({ level: 'host', emails: contacts.host.emails, org: contacts.host.org });
  if (advanced && contacts.cdn && (contacts.cdn.emails.length || contacts.cdn.form)) {
    ladder.push({ level: 'cdn', emails: contacts.cdn.form ? [] : contacts.cdn.emails, form: contacts.cdn.form, org: contacts.cdn.name });
  }
  if (advanced && contacts.registrar) ladder.push({ level: 'registrar', emails: contacts.registrar.emails, org: contacts.registrar.org });
  return ladder;
}

/**
 * Which step this notice uses, given how many notices the link already had.
 * { step, formStep }: step is the email step to send now (null = none);
 * formStep is a web-form step (Cloudflare) passed on the way, for the
 * admin to submit by hand.
 */
function pickStep(ladder, noticesSent) {
  if (!ladder.length) return { step: null, formStep: null };
  let i = Math.min(noticesSent, ladder.length - 1);
  let formStep = null;
  while (i < ladder.length && !ladder[i].emails.length) {
    if (ladder[i].form) formStep = ladder[i];
    i++;
  }
  if (i < ladder.length) return { step: ladder[i], formStep };
  // Past the end with only a form left: fall back to the last email step.
  const lastEmail = [...ladder].reverse().find((s) => s.emails.length) || null;
  return { step: lastEmail, formStep };
}

/**
 * The notice text. Keeps the DMCA §512(c)(3) elements: the work, the exact
 * URLs, the filer's contact details, the good-faith and accuracy
 * statements, and the signature. The customer's own contact details are
 * not included (the agent files on their behalf); a case number is.
 */
function buildNotice({ user, originalLinks, urls, domain, level = 'site', followUp = false, orgName = null, forceList = false }) {
  const agentName = process.env.DMCA_AGENT_NAME || '[DMCA_AGENT_NAME not set]';
  const agentAddress = process.env.DMCA_AGENT_ADDRESS || '[DMCA_AGENT_ADDRESS not set]';
  const agentEmail = process.env.DMCA_AGENT_EMAIL || process.env.REPORT_FROM_EMAIL;
  const many = forceList || urls.length > 1;

  const originalWorkLine = originalLinks?.length
    ? `The copyrighted work at issue is original content created by ${user.name}. Representative example(s) of the original, authorized work can be found at:\n${originalLinks.join('\n')}`
    : `The copyrighted work at issue is original content created by ${user.name}.`;

  const role = { host: 'the hosting provider', cdn: 'the CDN / network provider', registrar: 'the domain registrar' }[level];
  // Only states what happened: earlier notices were sent (a repeat), or no
  // contact for the site's operator was found (a first notice to the host).
  const why = followUp
    ? 'Earlier notice(s) about this content were sent and it is still accessible.'
    : "We could not find a working contact for the site's operator.";
  const escalation = role
    ? [``, `You are receiving this notice as ${role}${orgName ? ` (${orgName})` : ''} for ${domain}. ${why} Please act on it or forward it to your customer.`]
    : [];

  const subject = many
    ? `${followUp ? 'Reminder: ' : ''}DMCA Takedown Notice — ${urls.length} item(s) on ${domain}`
    : `${followUp ? 'Reminder: ' : ''}DMCA Takedown Notice — ${urls[0]}`;
  const body = [
    `This is a formal DMCA takedown notice under 17 U.S.C. §512.`,
    ...(followUp ? [``, `This is a follow-up to our earlier notice(s). The content listed below is still accessible.`] : []),
    ...escalation,
    ``,
    many
      ? `I am ${agentName}, submitting this notice as the authorized agent acting on behalf of the copyright owner, ${user.name}, regarding copyrighted content published without authorization at the following URL(s) on ${domain}:`
      : `I am ${agentName}, submitting this notice as the authorized agent acting on behalf of the copyright owner, ${user.name}, regarding copyrighted content published without authorization at the following URL:`,
    ...(many ? [``, ...urls.map((u) => `- ${u}`)] : [urls[0]]),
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
    `Reference: SentryVo case ${user.id}`,
  ].join('\n');
  return { subject, body };
}

module.exports = {
  LEVELS, LEVEL_LABELS, CDN_PROVIDERS,
  detectCdn, advancedEscalationAllowed, getContacts, buildLadder, pickStep, buildNotice,
};
