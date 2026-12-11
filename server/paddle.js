/**
 * Paddle Billing integration (the target provider; see billing.js).
 *
 * Checkout: the server creates a Paddle transaction for the plan's price
 * (POST /transactions) with our checkout reference and the partner code in
 * custom_data. Paddle returns `checkout.url`, built from the store's
 * "Default payment link" (Paddle > Checkout > Checkout settings), which
 * must be set to https://www.sentryvo.com/checkout.html, which loads
 * Paddle.js with the client-side token (PADDLE_CLIENT_TOKEN, served by
 * GET /api/billing/config) and opens the checkout for the `_ptxn` in its
 * address. The buyer enters their email on Paddle's checkout.
 *
 * Webhook: https://<your-backend>/api/paddle/webhook, subscribed to
 * transaction.completed and the subscription.* events. Verified with the
 * notification's secret key (PADDLE_WEBHOOK_SECRET) against the
 * Paddle-Signature header: "ts=<unix>;h1=<hmac-sha256 of `${ts}:${body}`>".
 *
 * Settings (.env):
 *   PADDLE_API_KEY            server API key (secret)
 *   PADDLE_CLIENT_TOKEN       client-side token for Paddle.js (public, live_/test_...)
 *   PADDLE_WEBHOOK_SECRET     the notification destination's secret key
 *   PADDLE_ENVIRONMENT        'production' (default) or 'sandbox'
 *   PADDLE_PRICE_<PLAN>       price id per plan (pri_...), e.g. PADDLE_PRICE_STARTER
 *   PADDLE_ALLOW_SANDBOX      'true' only for deliberate testing: sandbox
 *                             payments are fake and otherwise never
 *                             activate an account (test-mode guard)
 */
const crypto = require('crypto');

const PLAN_KEYS = ['creator', 'brand_starter', 'brand_growth', 'starter', 'pro', 'studio', 'single', 'multi', 'agency_starter', 'agency_growth'];
// Signatures older than this are refused (replayed requests).
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

const isSandbox = () => process.env.PADDLE_ENVIRONMENT === 'sandbox';
const apiBase = () => (isSandbox() ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com');
const priceFor = (planKey) => process.env[`PADDLE_PRICE_${String(planKey).toUpperCase()}`] || null;

async function createCheckout(planKey, { userId, referralCode = null }) {
  const priceId = PLAN_KEYS.includes(planKey) ? priceFor(planKey) : null;
  if (!priceId) throw new Error(`No Paddle price configured for plan "${planKey}"`);
  if (!process.env.PADDLE_API_KEY) throw new Error('PADDLE_API_KEY is not set');

  const res = await fetch(`${apiBase()}/transactions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.PADDLE_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ price_id: priceId, quantity: 1 }],
      // user_id is our checkout reference (users.checkout_ref), as with
      // Lemon Squeezy. The partner code is kept in our own database too.
      custom_data: { user_id: String(userId), ...(referralCode ? { referral_code: referralCode } : {}) },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Paddle transaction failed (${res.status}): ${body?.error?.detail || body?.error?.code || 'unknown error'}`);
  const url = body?.data?.checkout?.url;
  if (!url) throw new Error('Paddle returned no checkout URL. Set the Default payment link in Paddle > Checkout settings.');
  return url;
}

function verifyWebhook(rawBody, headers, now = Date.now()) {
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  const header = headers['paddle-signature'];
  if (!secret || !header) return false;
  const parts = Object.fromEntries(String(header).split(';').map((kv) => kv.split('=').map((x) => x.trim())));
  const ts = Number(parts.ts);
  if (!parts.ts || !parts.h1 || !Number.isFinite(ts)) return false;
  if (Math.abs(now / 1000 - ts) > MAX_SIGNATURE_AGE_SECONDS) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${parts.ts}:`).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(parts.h1, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Paddle subscription status -> account status. A cancellation is first a
// scheduled change (status stays active until the period ends), then
// status 'canceled': protection runs to the end of the paid period.
// past_due keeps scanning while Paddle retries the payment.
function accountStatusFor(status) {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
      return 'active';
    case 'paused':
      return 'paused';
    default: // 'canceled' or anything unknown
      return 'expired';
  }
}

function parseWebhook(rawBody) {
  const event = JSON.parse(rawBody.toString('utf8'));
  const name = event?.event_type || '';
  const data = event?.data || {};
  const out = {
    name,
    // Sandbox events are test payments (the sandbox has its own secret,
    // so a sandbox event only verifies on a server set up for sandbox).
    testMode: isSandbox(),
    checkoutRef: data.custom_data?.user_id ? String(data.custom_data.user_id) : null,
    subscriptionId: null,
    kind: 'other', status: null, providerStatus: null, endsAt: null, portalUrl: null,
  };
  if (name === 'transaction.completed') {
    out.kind = 'order';
    out.subscriptionId = data.subscription_id ? String(data.subscription_id) : null;
  } else if (name.startsWith('subscription.')) {
    out.kind = 'subscription';
    out.subscriptionId = data.id ? String(data.id) : null;
    out.providerStatus = data.status;
    out.status = accountStatusFor(data.status);
    if (data.scheduled_change?.action === 'cancel') out.endsAt = data.scheduled_change.effective_at || null;
    else if (data.status === 'canceled') out.endsAt = data.canceled_at || null;
    // Paddle has no fixed portal link per subscription; the dashboard falls
    // back to "use the link in your receipt email or contact us".
  }
  return out;
}

module.exports = {
  name: 'paddle',
  label: 'Paddle',
  allowTestMode: () => process.env.PADDLE_ALLOW_SANDBOX === 'true',
  hasCheckout: (planKey) => Boolean(priceFor(planKey) && process.env.PADDLE_API_KEY),
  createCheckout,
  verifyWebhook,
  parseWebhook,
  accountStatusFor,
};
