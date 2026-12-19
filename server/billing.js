/**
 * Billing: one interface in front of the payment providers, so the
 * provider can change without touching the rest of the app.
 *
 * Each provider module (lemonsqueezy.js, paddle.js, polar.js) exports:
 *   name, label
 *   hasCheckout(planKey)                 -> is a checkout set up for this plan
 *   createCheckout(planKey, {userId, name, email, referralCode}) -> Promise<url>
 *   verifyWebhook(rawBody, headers)      -> boolean (signature check on the raw body)
 *   parseWebhook(rawBody)                -> neutral event (see lemonsqueezy.js parseWebhook)
 *   allowTestMode()                      -> whether test payments may activate accounts
 *
 * New checkouts use BILLING_PROVIDER ('polar' by default; Lemon Squeezy
 * suspended the store and Paddle declined the account, so those two would
 * only fail). Webhooks from BOTH providers are always handled (each has its
 * own URL), so existing Lemon Squeezy subscribers keep working while new
 * customers pay through Paddle. users.billing_provider records who bills
 * each account (NULL = Lemon Squeezy, every account from before this).
 *
 * Partner referrals do not depend on the provider: the code is saved on the
 * account (users.referral_code) at sign-up and the referrals page reads it
 * from there.
 */
const db = require('./db');

const PROVIDERS = {
  lemonsqueezy: require('./lemonsqueezy'),
  paddle: require('./paddle'),
  polar: require('./polar'),
};

// Polar by default: the Lemon Squeezy store is suspended and Paddle declined
// the account, so neither takes new checkouts. Their webhooks stay.
function providerName() {
  const name = String(process.env.BILLING_PROVIDER || 'polar').toLowerCase();
  return PROVIDERS[name] ? name : 'polar';
}

// Whether the current provider can take a payment for this plan now.
function checkoutReady(planKey) {
  return provider().hasCheckout(planKey);
}

function provider(name = providerName()) {
  return PROVIDERS[name];
}

// The checkout link for a new account, from the current provider.
async function createCheckout(planKey, opts) {
  return provider().createCheckout(planKey, opts);
}

/**
 * Applies one webhook to the account it belongs to. Shared by every
 * provider, so activation, the test-mode guard and status changes behave
 * the same whoever sent it. Returns a short note for the HTTP reply.
 */
async function handleWebhook(providerKey, rawBody, headers) {
  const p = provider(providerKey);
  if (!p.verifyWebhook(rawBody, headers)) return { httpStatus: 401, body: { error: 'Invalid signature' } };

  const ev = p.parseWebhook(rawBody);
  // Rule: test orders never create customers.
  if (ev.testMode && !p.allowTestMode()) {
    console.warn(`${p.label} webhook ${ev.name}: ignored, it is a TEST MODE event`);
    return { httpStatus: 200, body: { received: true, note: 'test mode event ignored' } };
  }

  // Find the account: by the checkout reference we passed to the provider,
  // or else by the subscription id saved on activation.
  let user = ev.checkoutRef ? await db.getUserByCheckoutRef(ev.checkoutRef) : null;
  if (!user && ev.subscriptionId) user = await db.getUserBySubscriptionId(ev.subscriptionId);
  if (!user) {
    console.warn(`${p.label} webhook ${ev.name}: no matching account (checkout_ref ${ev.checkoutRef || '-'}, subscription ${ev.subscriptionId || '-'})`);
    return { httpStatus: 200, body: { received: true, note: 'no matching account' } };
  }

  // An account whose service was ended by the admin (endservice.js) is
  // never brought back by a payment event; it is only logged.
  if (user.ended_at && (ev.kind === 'order' || ev.kind === 'subscription')) {
    console.warn(`${p.label} ${ev.name}: ${user.email} had their service ended on ${new Date(user.ended_at).toISOString()}; not changed. Check the subscription is cancelled.`);
    return { httpStatus: 200, body: { received: true, note: 'service ended for this account' } };
  }

  if (ev.kind === 'order') {
    const firstPayment = user.status === 'pending_payment';
    await db.setUserActiveByCheckoutRef(user.checkout_ref, ev.subscriptionId);
    await db.setBillingProvider(user.id, p.name);
    console.log(`Activated ${user.email} via ${p.label} ${ev.name}`);
    // Welcome email on the first payment only (renewals also send order
    // events). A mail failure never blocks the activation.
    if (firstPayment) {
      require('./emailReport').sendAccountActivatedEmail(user)
        .then(() => console.log(`Welcome email sent to ${user.email}`))
        .catch((err) => console.error(`Welcome email to ${user.email} failed:`, err.message));
    }
  } else if (ev.kind === 'subscription') {
    await db.setSubscriptionState(user.id, {
      status: ev.status, lsStatus: ev.providerStatus, endsAt: ev.endsAt, subscriptionId: ev.subscriptionId,
    });
    await db.setBillingProvider(user.id, p.name);
    if (user.role === 'agency_owner' && user.agency_id) await db.setAgencyMembersStatus(user.agency_id, ev.status);
    if (ev.portalUrl) await db.setCustomerPortalUrl(user.id, ev.portalUrl);
    console.log(`${p.label} ${ev.name}: ${user.email} is now ${ev.status} (provider status: ${ev.providerStatus})`);
  } else {
    console.log(`${p.label} webhook received: ${ev.name} for ${user.email} (no action taken)`);
  }
  return { httpStatus: 200, body: { received: true } };
}

module.exports = { PROVIDERS, providerName, provider, checkoutReady, createCheckout, handleWebhook };
