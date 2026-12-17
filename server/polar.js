/**
 * Polar integration (polar.sh, merchant of record; see billing.js).
 *
 * Checkout: the server creates a Polar checkout session for the plan's
 * product (POST /v1/checkouts/) with our checkout reference in `metadata`
 * and as the customer's external id, plus the buyer's email and name, and
 * sends the buyer to the returned `url` (Polar's hosted checkout). Polar
 * copies the checkout metadata onto the order and the subscription, so
 * every webhook carries the reference back.
 *
 * Webhook: https://<your-backend>/api/polar/webhook, format "Raw", events
 * order.paid and subscription.* (created, updated, active, canceled,
 * uncanceled, revoked). Polar signs with the Standard Webhooks scheme:
 * headers webhook-id, webhook-timestamp, webhook-signature ("v1,<base64>"),
 * HMAC-SHA256 of `${id}.${timestamp}.${body}`, keyed with the webhook
 * secret's UTF-8 bytes (POLAR_WEBHOOK_SECRET).
 *
 * Settings (.env):
 *   POLAR_ACCESS_TOKEN        organization access token (secret), scopes
 *                             checkouts:write (and products:read)
 *   POLAR_WEBHOOK_SECRET      the webhook endpoint's secret
 *   POLAR_ENVIRONMENT         'production' (default) or 'sandbox'
 *   POLAR_PRODUCT_<PLAN>      product id per plan, e.g. POLAR_PRODUCT_CREATOR
 *   POLAR_SUCCESS_URL         optional; default
 *                             https://www.sentryvo.com/success.html?checkout_id={CHECKOUT_ID}
 *   POLAR_PORTAL_URL          optional customer portal link shown on the
 *                             dashboard, e.g. https://polar.sh/<org-slug>/portal
 *   POLAR_ALLOW_SANDBOX       'true' only for deliberate testing: sandbox
 *                             payments are fake and otherwise never
 *                             activate an account (test-mode guard)
 */
const crypto = require('crypto');

const PLAN_KEYS = ['creator', 'brand_starter', 'brand_growth', 'starter', 'pro', 'studio', 'single', 'multi', 'agency_starter', 'agency_growth'];
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;
const DEFAULT_SUCCESS_URL = 'https://www.sentryvo.com/success.html?checkout_id={CHECKOUT_ID}';

const isSandbox = () => process.env.POLAR_ENVIRONMENT === 'sandbox';
const apiBase = () => (isSandbox() ? 'https://sandbox-api.polar.sh/v1' : 'https://api.polar.sh/v1');
const productFor = (planKey) => process.env[`POLAR_PRODUCT_${String(planKey).toUpperCase()}`] || null;

async function createCheckout(planKey, { userId, name = null, email = null, referralCode = null }) {
  const productId = PLAN_KEYS.includes(planKey) ? productFor(planKey) : null;
  if (!productId) throw new Error(`No Polar product configured for plan "${planKey}"`);
  if (!process.env.POLAR_ACCESS_TOKEN) throw new Error('POLAR_ACCESS_TOKEN is not set');

  const ref = String(userId);
  const body = {
    products: [productId],
    success_url: process.env.POLAR_SUCCESS_URL || DEFAULT_SUCCESS_URL,
    external_customer_id: ref,
    // user_id is our checkout reference (users.checkout_ref), as with the
    // other providers. The partner code is kept in our own database too.
    metadata: { user_id: ref, ...(referralCode ? { referral_code: String(referralCode) } : {}) },
  };
  if (email) body.customer_email = String(email);
  if (name) body.customer_name = String(name);

  const res = await fetch(`${apiBase()}/checkouts/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.POLAR_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = Array.isArray(out?.detail) ? out.detail.map((d) => d.msg).join('; ') : out?.detail || out?.error;
    throw new Error(`Polar checkout failed (${res.status}): ${detail || 'unknown error'}`);
  }
  if (!out?.url) throw new Error('Polar returned no checkout URL');
  return out.url;
}

// Standard Webhooks signature check.
function verifyWebhook(rawBody, headers, now = Date.now()) {
  const secret = process.env.POLAR_WEBHOOK_SECRET;
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'];
  if (!secret || !id || !ts || !sigHeader) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(now / 1000 - tsNum) > MAX_SIGNATURE_AGE_SECONDS) return false;

  // Polar keys the HMAC with the secret's own bytes. A secret given in the
  // generic "whsec_<base64>" form is also accepted.
  const keys = [Buffer.from(secret, 'utf8')];
  if (secret.startsWith('whsec_')) keys.push(Buffer.from(secret.slice(6), 'base64'));

  const given = String(sigHeader).split(' ')
    .map((s) => s.split(','))
    .filter(([v, sig]) => v === 'v1' && sig)
    .map(([, sig]) => Buffer.from(sig, 'utf8'));
  for (const key of keys) {
    const expected = Buffer.from(
      crypto.createHmac('sha256', key).update(`${id}.${ts}.`).update(rawBody).digest('base64'), 'utf8');
    if (given.some((g) => g.length === expected.length && crypto.timingSafeEqual(g, expected))) return true;
  }
  return false;
}

// Polar subscription status -> account status. A cancellation at period
// end keeps status 'active' (cancel_at_period_end) until the period ends,
// so protection runs to the end of what was paid. past_due keeps scanning
// while Polar retries the payment.
function accountStatusFor(status) {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
      return 'active';
    default: // 'canceled', 'unpaid', anything unknown
      return 'expired';
  }
}

function parseWebhook(rawBody) {
  const event = JSON.parse(rawBody.toString('utf8'));
  const name = event?.type || '';
  const data = event?.data || {};
  const ref = data.metadata?.user_id || data.customer?.external_id || null;
  const out = {
    name,
    testMode: isSandbox(),
    checkoutRef: ref ? String(ref) : null,
    subscriptionId: null,
    kind: 'other', status: null, providerStatus: null, endsAt: null,
    portalUrl: process.env.POLAR_PORTAL_URL || null,
  };
  if (name === 'order.paid') {
    out.kind = 'order';
    out.subscriptionId = data.subscription_id ? String(data.subscription_id) : null;
  } else if (name.startsWith('subscription.')) {
    out.subscriptionId = data.id ? String(data.id) : null;
    // 'incomplete' means the first payment hasn't gone through yet: leave
    // the account as it is (pending payment) until order.paid arrives.
    if (data.status === 'incomplete' || data.status === 'incomplete_expired') return out;
    out.kind = 'subscription';
    out.providerStatus = data.status;
    out.status = accountStatusFor(data.status);
    if (data.cancel_at_period_end) out.endsAt = data.current_period_end || data.ends_at || null;
    else if (out.status === 'expired') out.endsAt = data.ended_at || data.canceled_at || null;
  }
  return out;
}

module.exports = {
  name: 'polar',
  label: 'Polar',
  allowTestMode: () => process.env.POLAR_ALLOW_SANDBOX === 'true',
  hasCheckout: (planKey) => Boolean(productFor(planKey) && process.env.POLAR_ACCESS_TOKEN),
  createCheckout,
  verifyWebhook,
  parseWebhook,
  accountStatusFor,
};
