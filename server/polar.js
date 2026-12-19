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
  // Trimmed: a space or line break pasted with the secret would break every check.
  const secret = String(process.env.POLAR_WEBHOOK_SECRET || '').trim();
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'];
  // Each refusal logs why (never the secret), so a 401 can be diagnosed from the logs.
  const refuse = (why) => { console.warn(`Polar webhook refused: ${why}`); return false; };
  if (!secret) return refuse('POLAR_WEBHOOK_SECRET is not set on the server');
  if (!id || !ts || !sigHeader) return refuse('the request has no webhook-id / webhook-timestamp / webhook-signature headers (not sent by Polar?)');
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return refuse(`webhook-timestamp is not a number: ${String(ts).slice(0, 20)}`);
  const age = Math.round(now / 1000 - tsNum);
  if (Math.abs(age) > MAX_SIGNATURE_AGE_SECONDS) return refuse(`the signature is ${age} seconds old (limit ${MAX_SIGNATURE_AGE_SECONDS}); the server clock or a delayed redelivery`);

  // Same keys as Polar's own SDK (validateEvent): the secret's UTF-8 bytes,
  // and also the secret base64-decoded (after an optional "whsec_" prefix)
  // when it decodes to something else.
  const keys = [Buffer.from(secret, 'utf8')];
  const remainder = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  if (/^[A-Za-z0-9+/_-]+=*$/.test(remainder)) {
    const decoded = Buffer.from(remainder.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (decoded.length > 0 && !decoded.equals(keys[0])) keys.push(decoded);
  }

  // Compare the decoded signature bytes, as the SDK does.
  const given = String(sigHeader).split(' ')
    .map((s) => s.split(','))
    .filter(([v, sig]) => v === 'v1' && sig)
    .map(([, sig]) => Buffer.from(sig, 'base64'))
    .filter((b) => b.length === 32);
  const signed = Buffer.concat([Buffer.from(`${id}.${Math.floor(tsNum)}.`, 'utf8'), Buffer.from(rawBody)]);
  for (const key of keys) {
    const expected = crypto.createHmac('sha256', key).update(signed).digest();
    if (given.some((g) => crypto.timingSafeEqual(g, expected))) return true;
  }
  const shape = secret.startsWith('polar_') ? 'starts with "polar_"' : secret.startsWith('whsec_') ? 'starts with "whsec_"' : 'has no known prefix';
  return refuse(`signature does not match POLAR_WEBHOOK_SECRET (the secret on the server is ${secret.length} characters and ${shape}). `
    + `Copy the secret of THIS webhook endpoint again (the sandbox and live accounts each have their own) and paste it exactly.`);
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
