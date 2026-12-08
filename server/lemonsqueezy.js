/**
 * Lemon Squeezy integration.
 *
 * Uses the simplest supported flow: a "checkout link" per plan (copied from
 * your Lemon Squeezy dashboard — Store > Products > [product] > Share), with
 * query params appended to prefill the buyer's details and attach custom
 * data linking the purchase back to your local user record.
 *
 * PRICING MODEL: two plans, same 40% first-time-customer discount on both:
 *   - Single Keyword/Account: $50/mo, 40% off first payment (→ $30)
 *   - Multiple Keywords/Accounts: $100/mo, 40% off first payment (→ $60)
 *
 * Because both plans use the SAME percentage, one discount code covers
 * both — set it up once in your dashboard:
 *   Store > Discounts > New Discount
 *     - "FIRST40": 40% off, store-wide (applies to all products),
 *       restricted to "New customers only"
 *   Lemon Squeezy enforces "new customers only" server-side, so the code
 *   can't be reused or abused by editing the URL. Put the code in
 *   LEMONSQUEEZY_FIRST_ORDER_DISCOUNT_CODE in .env.
 *
 * No API key is needed for this flow (that's only required if you want to
 * generate checkouts dynamically via the API instead of query params — see
 * https://docs.lemonsqueezy.com/api/checkouts if you outgrow this later).
 *
 * You DO need the webhook signing secret, to verify that webhook requests
 * really came from Lemon Squeezy.
 */
require('dotenv').config();
const crypto = require('crypto');

const CHECKOUT_URLS = {
  // Creator-protection plans (plans.js). No first-order discount on these.
  starter: process.env.LEMONSQUEEZY_CHECKOUT_URL_STARTER,
  pro: process.env.LEMONSQUEEZY_CHECKOUT_URL_PRO,
  studio: process.env.LEMONSQUEEZY_CHECKOUT_URL_STUDIO,
  single: process.env.LEMONSQUEEZY_CHECKOUT_URL_SINGLE,
  multi: process.env.LEMONSQUEEZY_CHECKOUT_URL_MULTI,
  // Agency Enterprise has no checkout link — it routes to the Contact Sales
  // form on agencies.html instead, since its pricing is negotiated directly.
  agency_starter: process.env.LEMONSQUEEZY_CHECKOUT_URL_AGENCY_STARTER,
  agency_growth: process.env.LEMONSQUEEZY_CHECKOUT_URL_AGENCY_GROWTH,
};

function buildCheckoutUrl(planKey, { userId, name, email, referralCode = null }) {
  const base = CHECKOUT_URLS[planKey];
  if (!base) {
    throw new Error(`No Lemon Squeezy checkout URL configured for plan "${planKey}"`);
  }

  const url = new URL(base);
  url.searchParams.set('checkout[email]', email);
  url.searchParams.set('checkout[name]', name);
  url.searchParams.set('checkout[custom][user_id]', String(userId));
  // Keeps the buyer on a consistent, embeddable experience; safe to remove.
  url.searchParams.set('embed', '1');

  // The 40% first-order discount only applies to individual plans (single/
  // multi) — agency tiers have their own flat pricing and were never meant
  // to get this discount. This check is a deliberate safety net independent
  // of however the discount is scoped in the Lemon Squeezy dashboard, so a
  // dashboard setting getting changed later can't silently re-introduce
  // the discount on agency checkouts.
  const discountEligiblePlans = ['single', 'multi'];
  const discountCode = process.env.LEMONSQUEEZY_FIRST_ORDER_DISCOUNT_CODE;
  if (discountCode && discountEligiblePlans.includes(planKey)) {
    url.searchParams.set('checkout[discount_code]', discountCode);
  }

  // Send the buyer back to your success page after payment completes.
  // This is a fallback — also set the same URL as the product's default
  // "Redirect URL" in Lemon Squeezy's dashboard (Product > Checkout tab),
  // since that's the setting Lemon Squeezy is guaranteed to honor even if
  // this query param behavior changes.
  // Sales partner referral: Lemon Squeezy credits the order to the affiliate
  // whose code is in `aff` (their links look like ?aff=CODE).
  if (referralCode) {
    url.searchParams.set('aff', referralCode);
  }

  if (process.env.SENTRYVO_SITE_URL) {
    url.searchParams.set('checkout[redirect_url]', `${process.env.SENTRYVO_SITE_URL}/success.html`);
  }

  return url.toString();
}

/**
 * Verifies the X-Signature header Lemon Squeezy sends with every webhook.
 * IMPORTANT: this must run against the *raw* request body bytes, before any
 * JSON parsing — see index.js, which uses express.raw() for this route.
 */
function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = process.env.LEMONSQUEEZY_WEBHOOK_SECRET;
  if (!secret || !signatureHeader) return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const givenBuf = Buffer.from(signatureHeader, 'utf8');

  if (expectedBuf.length !== givenBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, givenBuf);
}

// Maps a Lemon Squeezy subscription status to the account status the
// scanner obeys. A cancelled subscription keeps scanning until its paid
// period ends (Lemon Squeezy then sends subscription_expired). past_due
// keeps scanning while Lemon Squeezy retries the payment; once the retries
// fail it becomes unpaid and scanning stops.
function accountStatusFor(lsStatus) {
  switch (lsStatus) {
    case 'active':
    case 'on_trial':
    case 'past_due':
    case 'cancelled':
      return 'active';
    case 'paused':
      return 'paused';
    default: // 'expired', 'unpaid', or anything unknown
      return 'expired';
  }
}

/**
 * A verified webhook body -> the provider-neutral event billing.js expects:
 * { name, testMode, checkoutRef, subscriptionId, kind, status,
 *   providerStatus, endsAt, portalUrl }
 *   kind: 'order'        a first payment: activate the account
 *         'subscription' a subscription changed: apply `status`
 *         'other'        nothing to do
 */
function parseWebhook(rawBody) {
  const event = JSON.parse(rawBody.toString('utf8'));
  const name = event?.meta?.event_name || '';
  const isSubscription = event?.data?.type === 'subscriptions';
  const attrs = event?.data?.attributes || {};
  const out = {
    name,
    testMode: event?.meta?.test_mode === true,
    checkoutRef: event?.meta?.custom_data?.user_id ? String(event.meta.custom_data.user_id) : null,
    subscriptionId: isSubscription ? String(event.data.id) : null,
    kind: 'other', status: null, providerStatus: null, endsAt: null, portalUrl: null,
  };
  if (name === 'order_created') {
    out.kind = 'order';
  } else if (isSubscription && name.startsWith('subscription_')) {
    // Every subscription_* event carries the subscription's current status,
    // so one mapping covers created, updated, cancelled, resumed, expired,
    // paused and unpaused. Invoice events (subscription_payment_*) are
    // 'other': Lemon Squeezy retries a failed payment and then sends
    // subscription_updated with past_due or unpaid.
    out.kind = 'subscription';
    out.providerStatus = attrs.status;
    out.status = accountStatusFor(attrs.status);
    out.endsAt = attrs.status === 'cancelled' ? attrs.ends_at || null : null;
    // A "manage your subscription" link for the dashboard's Billing tab.
    out.portalUrl = attrs.urls?.customer_portal || null;
  }
  return out;
}

module.exports = {
  name: 'lemonsqueezy',
  label: 'Lemon Squeezy',
  // Test-mode orders are fake payments and never activate an account,
  // unless LEMONSQUEEZY_ALLOW_TEST_MODE=true (deliberate testing only).
  allowTestMode: () => process.env.LEMONSQUEEZY_ALLOW_TEST_MODE === 'true',
  hasCheckout: (planKey) => Boolean(CHECKOUT_URLS[planKey]),
  createCheckout: async (planKey, opts) => buildCheckoutUrl(planKey, opts),
  verifyWebhook: (rawBody, headers) => verifyWebhookSignature(rawBody, headers['x-signature']),
  parseWebhook,
  accountStatusFor,
  // Kept for anything that still imports them directly.
  buildCheckoutUrl, verifyWebhookSignature,
};
