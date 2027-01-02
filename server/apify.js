/**
 * Shared Apify runner for the admin Marketplace check (apifyAds.js for
 * Facebook/Instagram ads, apifyTikTokShop.js for TikTok Shop).
 *
 * One token and one monthly spending limit cover every Apify tool:
 *   APIFY_TOKEN              required; without it Apify searches are skipped
 *   APIFY_MONTHLY_LIMIT_USD  stop using Apify for the month past this (default 4)
 *
 * The spend is an estimate (results returned × the tool's price per
 * result), kept per calendar month in app_state. Before a run, the most it
 * can cost is reserved, so two tools running at the same time can't both
 * use the same money; each run also sends maxTotalChargeUsd to Apify.
 */
const db = require('./db');

const API = 'https://api.apify.com/v2';
const STATE_KEY = 'apify_spend';

const token = () => (process.env.APIFY_TOKEN || '').trim();
const monthlyLimit = () => Math.max(0, Number(process.env.APIFY_MONTHLY_LIMIT_USD ?? 4));
const thisMonth = () => new Date().toISOString().slice(0, 7);

let reserved = 0;
let writeChain = Promise.resolve();

async function getSpend() {
  try {
    const raw = await db.getAppState(STATE_KEY);
    const s = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (s && s.month === thisMonth()) return Number(s.usd) || 0;
  } catch (e) { /* no record yet */ }
  return 0;
}

// Writes run one after another so two tools finishing together don't
// overwrite each other's spend.
function addSpend(usd) {
  const next = writeChain.then(async () => {
    const total = (await getSpend()) + usd;
    await db.setAppState(STATE_KEY, JSON.stringify({ month: thisMonth(), usd: Math.round(total * 10000) / 10000 }));
    return total;
  });
  writeChain = next.catch(() => {});
  return next;
}

/**
 * Run an Apify actor and return its dataset items.
 * opts: { label, actor, input, maxItems, price, fixedUsd, timeoutSecs }
 * (fixedUsd: a start fee some tools charge per run, on top of the per-result price)
 * Returns { status: 'ok'|'off'|'limit'|'failed', items, costUsd,
 *           spentThisMonth, monthlyLimit, reason }
 * `input` can be a function (maxItems) => input, so the tool can be told
 * how many results it may return after the budget is known.
 */
async function runActor({ label, actor, input, maxItems, price, fixedUsd = 0, timeoutSecs = 150 }) {
  const limitUsd = monthlyLimit();
  const base = { items: [], costUsd: 0, monthlyLimit: limitUsd };
  if (!token()) return { ...base, status: 'off', spentThisMonth: 0, reason: 'APIFY_TOKEN is not set in Render' };
  const spent = await getSpend();
  const left = limitUsd - spent - reserved;
  if (left < fixedUsd + price * 5) {
    return { ...base, status: 'limit', spentThisMonth: spent, reason: `this month's Apify limit of $${limitUsd.toFixed(2)} is reached (about $${spent.toFixed(2)} used)` };
  }
  const n = Math.max(1, Math.min(maxItems, Math.floor((left - fixedUsd) / Math.max(price, 0.0001))));
  const hold = fixedUsd + n * price;
  reserved += hold;
  const qs = new URLSearchParams({ timeout: String(timeoutSecs), maxItems: String(n), maxTotalChargeUsd: Math.max(0.01, hold * 1.2).toFixed(2), clean: 'true' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), (timeoutSecs + 20) * 1000);
  try {
    const res = await fetch(`${API}/acts/${encodeURIComponent(actor.trim().replace('/', '~'))}/run-sync-get-dataset-items?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(typeof input === 'function' ? input(n) : input),
      signal: ctrl.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const why = String((body && body.error && (body.error.message || body.error.type)) || `HTTP ${res.status}`).replace(/\.+$/, '');
      if (res.status === 401 || res.status === 403) throw new Error(`Apify refused the token (${why}). Check APIFY_TOKEN in Render`);
      if (res.status === 402) throw new Error(`Apify credit used up (${why})`);
      throw new Error(why);
    }
    const items = (Array.isArray(body) ? body : []).filter((it) => it && typeof it === 'object');
    const costUsd = fixedUsd + items.length * price;
    const spentThisMonth = costUsd ? await addSpend(costUsd) : spent;
    return { status: 'ok', items, costUsd, spentThisMonth, monthlyLimit: limitUsd };
  } catch (err) {
    const reason = err.name === 'AbortError' ? 'the search took too long' : String(err.message).replace(/\.+$/, '');
    console.warn(`Apify ${label} failed:`, reason);
    return { ...base, status: 'failed', spentThisMonth: spent, reason };
  } finally {
    reserved -= hold;
    clearTimeout(timer);
  }
}

/** "Estimated Apify cost $0.07; about $0.19 of $4.00 used this month." */
function costLine(run) {
  return `Estimated Apify cost $${(run.costUsd || 0).toFixed(2)}; about $${(run.spentThisMonth || 0).toFixed(2)} of $${(run.monthlyLimit || 0).toFixed(2)} used this month.`;
}

module.exports = { runActor, costLine, getSpend };
