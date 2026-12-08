/**
 * Plans and their limits — the one place to change prices and limits.
 *
 * Starter / Pro / Studio are the creator-protection plans (SPEC_CREATOR_PROTECTION.md,
 * Packages). The older Single / Multiple plans and the agency tiers stay for
 * existing customers with their behaviour unchanged (no product or name
 * limits). A field left null means "no limit".
 *
 *   products       product or course titles (aliases.kind = 'product')
 *   names          names, brand names and usernames (aliases.kind = 'name')
 *   fingerprints   photo fingerprints
 *   scanHours      hours between scans
 *   lensDays       days between reverse image searches
 *   escalation     CDN and registrar steps of the escalation ladder
 *   reportDays     days between report emails (new links)
 *   resultsDays    days between results emails (results.js)
 *   brands         brands or creators covered (informational; see notes)
 */
const PLANS = {
  starter: {
    label: 'Starter', price: 19, selfServe: true,
    brands: 1, products: 3, names: 3, fingerprints: 50,
    scanHours: 24, lensDays: 7, escalation: false, reportDays: 3, resultsDays: 30,
  },
  pro: {
    label: 'Pro', price: 39, selfServe: true,
    brands: 1, products: 10, names: 10, fingerprints: 300,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 7,
  },
  studio: {
    label: 'Studio', price: 99, selfServe: true,
    brands: 5, products: 50, names: 30, fingerprints: 1000,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 7,
  },

  // Existing customers (not offered to new sign-ups).
  single: {
    label: 'Single Keyword/Account', price: 50, selfServe: false,
    brands: 1, products: null, names: null, fingerprints: 300,
    scanHours: 24, lensDays: 1, escalation: true, reportDays: 3, resultsDays: 30,
  },
  multi: {
    label: 'Multiple Keywords/Accounts', price: 100, selfServe: false,
    brands: 1, products: null, names: null, fingerprints: 300,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 30,
  },
  agency_starter: {
    label: 'Agency Starter', price: 200, selfServe: false,
    brands: 5, products: null, names: null, fingerprints: 300,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 3, resultsDays: 30,
  },
  agency_growth: {
    label: 'Agency Growth', price: 500, selfServe: false,
    brands: 15, products: null, names: null, fingerprints: 300,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 3, resultsDays: 30,
  },
  agency_enterprise: {
    label: 'Agency Enterprise', price: null, selfServe: false,
    brands: null, products: null, names: null, fingerprints: 300,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 3, resultsDays: 30,
  },
};

// The plans a new customer can choose at sign-up, in order.
const SIGNUP_PLANS = ['starter', 'pro', 'studio'];
// Plans the admin can give a client directly (Fiverr and similar).
const ADMIN_PLANS = ['starter', 'pro', 'studio', 'single', 'multi'];

// Environment overrides for the old plans' scan intervals (as before).
function hoursFromEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
PLANS.multi.scanHours = hoursFromEnv('SCAN_INTERVAL_HOURS_MULTI', PLANS.multi.scanHours);
PLANS.single.scanHours = hoursFromEnv('SCAN_INTERVAL_HOURS_SINGLE', PLANS.single.scanHours);

// Unknown plan names fall back to Multiple (the old default behaviour).
function planFor(planOrUser) {
  const key = typeof planOrUser === 'string' ? planOrUser : planOrUser?.plan;
  return PLANS[key] || PLANS.multi;
}

function planLabel(key) {
  return PLANS[key]?.label || String(key || '');
}

// The next plan up for an upgrade prompt (null if there is none).
function upgradeFrom(key) {
  const i = SIGNUP_PLANS.indexOf(key);
  return i >= 0 && i < SIGNUP_PLANS.length - 1 ? SIGNUP_PLANS[i + 1] : null;
}

// What a customer uses against their plan's limits.
function usageFor(user, { products = 0, names = 0, fingerprints = 0 } = {}) {
  const plan = planFor(user);
  const item = (used, limit) => ({ used, limit, atLimit: limit !== null && used >= limit });
  return {
    plan: user.plan,
    planLabel: plan.label,
    products: item(products, plan.products),
    names: item(names, plan.names),
    fingerprints: item(fingerprints, plan.fingerprints),
    scanHours: plan.scanHours,
    lensDays: plan.lensDays,
    escalation: plan.escalation,
    upgradeTo: upgradeFrom(user.plan),
    upgradeLabel: upgradeFrom(user.plan) ? PLANS[upgradeFrom(user.plan)].label : null,
  };
}

module.exports = { PLANS, SIGNUP_PLANS, ADMIN_PLANS, planFor, planLabel, upgradeFrom, usageFor };
