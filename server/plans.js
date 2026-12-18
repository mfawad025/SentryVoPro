/**
 * Plans and their limits — the one place to change prices and limits.
 *
 * Two tracks (Dec 2026): Creator for one creator selling digital products
 * (copyright protection only), and Brand Starter / Brand Growth for brands and
 * online stores, which add fake account, counterfeit and marketplace reports
 * done by our team (managedReports a month, tracked by the team, not the
 * scanner). Enterprise is quote only.
 *
 * Starter / Pro / Studio (Phase 1), the older Single / Multiple plans and the
 * agency tiers stay for existing customers with their behaviour unchanged.
 * A field left null means "no limit".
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
 *   managedReports fake account / counterfeit reports a month by our team
 */
const PLANS = {
  creator: {
    label: 'Creator', price: 50, selfServe: true, track: 'creator',
    brands: 1, products: 15, names: 15, fingerprints: 500,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 7, managedReports: 0,
  },
  brand_starter: {
    label: 'Brand Starter', price: 149, selfServe: true, track: 'brand',
    brands: 1, products: 25, names: 25, fingerprints: 1000,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 30, managedReports: 20,
  },
  brand_growth: {
    label: 'Brand Growth', price: 299, selfServe: true, track: 'brand',
    brands: 3, products: 100, names: 60, fingerprints: 3000,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 14, managedReports: 60,
  },
  enterprise: {
    label: 'Enterprise', price: null, selfServe: false, track: 'brand',
    brands: null, products: null, names: null, fingerprints: 10000,
    scanHours: 6, lensDays: 1, escalation: true, reportDays: 1, resultsDays: 7, managedReports: null,
  },

  // Phase 1 plans: existing customers keep them; no longer offered at sign-up.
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
// All three are sold through the online checkout (Polar). Enterprise is
// quoted and set up by the admin on the add-client page.
const SIGNUP_PLANS = ['creator', 'brand_starter', 'brand_growth'];
// Plans the admin can give a client directly (Fiverr, Upwork and similar).
const ADMIN_PLANS = ['creator', 'brand_starter', 'brand_growth', 'enterprise', 'starter', 'pro', 'studio', 'single', 'multi'];
// Upgrade path for the upgrade prompt (Phase 1 plans lead to the new ones).
const UPGRADE_TO = { creator: 'brand_starter', brand_starter: 'brand_growth', starter: 'creator', pro: 'creator', studio: 'brand_starter' };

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
  return UPGRADE_TO[key] || null;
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
