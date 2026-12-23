// Records video 8, "How to create your SentryVo account", from the real site pages.
//
// The site is served from this repo at its real address (www.sentryvo.com is
// routed to local files) and api.sentryvo.com is routed to a LOCAL copy of the
// real server (API env var, default http://localhost:4997), so the account is
// really created, paid for (a signed test webhook) and logged into, on a test
// database. The payment page itself is not shown: a title card explains it.
// The demo brand, emails and links are made up.
//
// Time is virtual: page timers and requestAnimationFrame run on Playwright's
// fake clock and every CSS animation is paused and stepped to the same clock,
// so the result is a smooth 30 fps video however slow the capture is.
//
// usage: API=http://localhost:4997 WEBHOOK_SECRET=whsec_... DB=postgres://... node record-signup.js <outdir> vertical|landscape
// writes <outdir>/f00000.jpg ... and <outdir>/events.json (scene/click times for the music)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const [OUT, LAYOUT = 'landscape'] = process.argv.slice(2);
const VERT = LAYOUT === 'vertical';
const VIEW = VERT ? { width: 432, height: 768, dsf: 2.5 } : { width: 1280, height: 720, dsf: 1.5 };
const FPS = 30;
const SITE = 'https://www.sentryvo.com';
const START = new Date('2026-12-20T10:00:00');
const API = process.env.API || 'http://localhost:4997';

// ---------- made-up example customer ----------
const DEMO = {
  name: 'Nova Demo',
  email: `nova.demo${Date.now() % 100000}@example.com`,
  mobile: '+1 555 010 2030',
  password: 'DemoPass2026!',
  products: 'Glow Serum, Night Repair Cream',
  aliases: 'Nova Skincare, novaskincare',
  links: 'https://novaskincare.example/shop',
};
// example links shown on the dashboard after the "few days later" card
const LEAKS = [
  ['serper', 'https://cheap-beauty-deals.example/nova-glow-serum-replica', 'removed', 20, 'Glow Serum'],
  ['serper_image', 'https://img-host.example/u/nova-serum-photo-01.jpg', 'removed', 30, 'Glow Serum'],
  ['serper', 'https://marketplace.example/listing/nova-night-repair-copy', 'reported', 40, 'Night Repair Cream'],
  ['serper', 'https://t.me/s/beauty_dupes_example', 'reported', 52, 'Nova Skincare'],
  ['serper_lens', 'https://pinboard.example/pin/88213', 'removed', 66, 'Glow Serum'],
  ['serper', 'https://forum.example/t/novaskincare-free-samples', 'found', 80, 'novaskincare'],
];
// ---------- overlay drawn inside the page (cursor, step captions, title cards) ----------
const OVERLAY = `(() => {
  const VERT = ${VERT};
  function build() {
    if (document.getElementById('__demo')) return;
    const host = document.createElement('div');
    host.id = '__demo';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    document.documentElement.appendChild(host);
    const r = host.attachShadow({ mode: 'open' });
    r.innerHTML = \`<style>
      *{box-sizing:border-box;margin:0}
      .cap{position:absolute;left:50%;\${VERT ? 'bottom:150px' : 'bottom:26px'};transform:translateX(-50%);width:max-content;max-width:\${VERT ? '400px' : '900px'};
        display:flex;align-items:center;gap:\${VERT ? 10 : 14}px;background:linear-gradient(160deg,rgba(28,44,82,.94),rgba(10,22,48,.94));color:#EAF0FA;border-radius:999px;backdrop-filter:blur(14px);
        padding:\${VERT ? '9px 16px 9px 9px' : '11px 24px 11px 11px'};box-shadow:inset 0 1px 0 rgba(255,255,255,.2),0 18px 40px -14px rgba(10,22,48,.6);border:1px solid rgba(255,255,255,.18)}
      .num{flex:none;width:\${VERT ? 34 : 40}px;height:\${VERT ? 34 : 40}px;border-radius:50%;background:linear-gradient(180deg,#3B6CF5,#1D4ED8);color:#fff;display:grid;place-items:center;
        font:700 \${VERT ? 15 : 17}px 'IBM Plex Sans',sans-serif}
      .txt{font:500 \${VERT ? 14.5 : 19}px/1.25 'IBM Plex Sans',system-ui,sans-serif;white-space:normal}
      .dots{position:absolute;left:50%;\${VERT ? 'bottom:134px' : 'bottom:8px'};transform:translateX(-50%);display:flex;gap:6px}
      .dots i{display:block;width:6px;height:6px;border-radius:3px;background:rgba(14,26,43,.22)}
      .dots i.on{width:18px;background:#1D4ED8}
      .cur{position:absolute;left:0;top:0;width:0;height:0}
      .arrow{position:absolute;left:-3px;top:-2px;width:26px;height:26px;filter:drop-shadow(0 3px 5px rgba(0,0,0,.35))}
      .touch{position:absolute;left:-17px;top:-17px;width:34px;height:34px;border-radius:50%;background:rgba(14,26,43,.28);border:2.5px solid rgba(255,255,255,.95);box-shadow:0 4px 12px rgba(0,0,0,.25)}
      .ring{position:absolute;left:-22px;top:-22px;width:44px;height:44px;border-radius:50%;border:3px solid #3B6CF5}
      .card{position:absolute;inset:0;background:#0A1630;color:#EAF0FA;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:30px;
        background-image:radial-gradient(40% 32% at 22% 18%, rgba(29,78,216,.6), transparent 70%),radial-gradient(42% 34% at 84% 86%, rgba(14,159,138,.4), transparent 70%),linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:auto,auto,44px 44px,44px 44px}
      .card .k{font:600 \${VERT ? 11 : 13}px 'IBM Plex Sans',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#7FA3FF;margin-bottom:18px}
      .card h1{font:700 \${VERT ? 32 : 54}px/1.08 'IBM Plex Sans',sans-serif;letter-spacing:-.025em;max-width:14ch}
      .card p{font:400 \${VERT ? 16 : 21}px/1.45 'IBM Plex Sans',sans-serif;color:#B7C3D8;margin-top:18px;max-width:30ch}
      .card .s{font:500 \${VERT ? 10.5 : 12}px 'IBM Plex Mono',monospace;color:#9FB0CC;margin-top:26px;letter-spacing:.06em}
      .card .logo{width:\${VERT ? 84 : 110}px;height:\${VERT ? 84 : 110}px;margin-bottom:22px;color:#EAF0FA}
      .card .url{margin-top:24px;font:600 \${VERT ? 15 : 20}px 'IBM Plex Mono',monospace;background:linear-gradient(180deg,#3B6CF5,#1D4ED8);box-shadow:0 10px 26px -10px rgba(29,78,216,.9);color:#fff;border-radius:999px;padding:12px 24px}
    </style><div class="cap"><div class="num"></div><div class="txt"></div></div><div class="dots"></div>
      <div class="cur"><svg class="arrow" viewBox="0 0 24 24"><path d="M3 2 L3 19 L8 14.5 L11.5 22 L14.5 20.6 L11 13.4 L17.5 13.4 Z" fill="#fff" stroke="#0A1630" stroke-width="1.6" stroke-linejoin="round"/></svg><div class="touch"></div><div class="ring"></div></div>
      <div class="card"></div>\`;
    window.__demoRoot = r;
  }
  const ease = (t) => (t < 0 ? 0 : t > 1 ? 1 : 1 - Math.pow(1 - t, 3));
  window.__demoSet = (s) => {
    build();
    const r = window.__demoRoot;
    const cap = r.querySelector('.cap');
    const k = ease(s.capT / 0.45);
    cap.style.display = s.step ? 'flex' : 'none';
    cap.style.opacity = k;
    cap.style.transform = 'translateX(-50%) translateY(' + ((1 - k) * 14) + 'px) scale(' + (0.94 + 0.06 * k) + ')';
    r.querySelector('.num').textContent = s.step || '';
    r.querySelector('.txt').textContent = s.text || '';
    const dots = r.querySelector('.dots');
    dots.style.display = s.step ? 'flex' : 'none';
    dots.innerHTML = Array.from({ length: s.total }, (_, i) => '<i class="' + (i + 1 === s.step ? 'on' : '') + '"></i>').join('');
    const cur = r.querySelector('.cur');
    cur.style.display = s.cursor.show ? 'block' : 'none';
    cur.style.transform = 'translate(' + s.cursor.x + 'px,' + s.cursor.y + 'px)';
    r.querySelector('.arrow').style.display = VERT ? 'none' : 'block';
    const press = s.cursor.clickT >= 0 && s.cursor.clickT < 0.12;
    r.querySelector('.touch').style.display = VERT ? 'block' : 'none';
    r.querySelector('.touch').style.transform = press ? 'scale(.8)' : 'scale(1)';
    r.querySelector('.arrow').style.transform = press ? 'scale(.88)' : 'scale(1)';
    const ring = r.querySelector('.ring');
    const rt = s.cursor.clickT / 0.5;
    ring.style.display = s.cursor.clickT >= 0 && rt < 1 ? 'block' : 'none';
    ring.style.opacity = 1 - rt;
    ring.style.transform = 'scale(' + (0.4 + 1.2 * ease(rt)) + ')';
    const card = r.querySelector('.card');
    card.style.display = s.card.opacity > 0.001 ? 'flex' : 'none';
    card.style.opacity = s.card.opacity;
    if (card.dataset.key !== s.card.key) { card.innerHTML = s.card.html || ''; card.dataset.key = s.card.key; }
    const inner = card.children;
    for (let i = 0; i < inner.length; i++) {
      const t = ease((s.card.t - 0.15 - i * 0.12) / 0.5);
      inner[i].style.opacity = t;
      inner[i].style.transform = 'translateY(' + (1 - t) * 18 + 'px)';
    }
  };
})();`;

const LOGO = '<svg class="logo" viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="none" stroke="currentColor" stroke-width="4.5"/><circle cx="32" cy="32" r="14.5" fill="none" stroke="currentColor" stroke-width="4" opacity=".35"/><path d="M32 32 L32 6 A26 26 0 0 1 54.5 19 Z" fill="#6E95FF"/><circle cx="46" cy="42" r="3.2" fill="currentColor"/><circle cx="32" cy="32" r="5" fill="#6E95FF"/></svg>';
const CARDS = {
  intro: `<div class="k">SentryVo · step by step</div><h1>Create your SentryVo account</h1><p>A real sign-up, start to finish, in about two minutes.</p><div class="s">Demo brand and details are made up</div>`,
  pay: `<div class="k">Step 6 · Secure payment</div><h1>Pay on Polar's secure checkout</h1><p>Card, Apple Pay or Google Pay. Polar is our payment partner and emails your receipt.</p><div class="s">Card details never touch SentryVo</div>`,
  later: `<div class="k">Meanwhile, SentryVo gets to work</div><h1>A few days later…</h1><p>Your products and brand names are scanned every 6 hours, and takedowns go out automatically.</p><div class="s">Example results</div>`,
  outro: `${LOGO}<h1>Get protected today</h1><p>Creator $50 · Brand Starter $149 · Brand Growth $299 a month. Cancel anytime.</p><div class="url">www.sentryvo.com</div>`,
};
const TOTAL_STEPS = 8;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: VIEW.width, height: VIEW.height },
    deviceScaleFactor: VIEW.dsf,
    colorScheme: 'light',
    reducedMotion: 'no-preference',
  });

  // ---------- network: real site files, fake backend ----------
  const cors = { 'access-control-allow-origin': SITE, 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    let jar = ''; // session cookie for the local API
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === 'www.sentryvo.com') {
      let p = decodeURIComponent(u.pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
      return route.fulfill({ path: file });
    }
    if (u.hostname.endsWith('polar.sh')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><body style="margin:0;background:#0E1A2B"></body>' });
    if (u.hostname === 'api.sentryvo.com') {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
      const resp = await route.fetch({ url: route.request().url().replace('https://api.sentryvo.com', API), headers: { ...route.request().headers(), cookie: jar, 'x-forwarded-for': '10.8.8.' + (VERT ? 1 : 2) } });
      const sc = resp.headers()['set-cookie'];
      if (sc && /sv_session=/.test(sc)) jar = sc.match(/sv_session=[^;]*/)[0];
      return route.fulfill({ response: resp, headers: { ...resp.headers(), ...cors } });
    }
    if (/fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) return route.continue();
    return route.abort(); // analytics, affiliate script, anything else
  });

  const page = await context.newPage();
  await page.addInitScript(OVERLAY);
  await page.clock.install({ time: START });
  await page.clock.pauseAt(START);

  // ---------- state + frame capture ----------
  let frame = 0;
  const events = [];
  const st = { step: 0, text: '', capFrame: 0, cursor: { x: VIEW.width * 0.6, y: VIEW.height * 0.6, show: false, clickFrame: -999 }, card: { key: '', html: '', opacity: 0, frame: 0 } };
  const ev = (type, extra = {}) => events.push({ type, t: +(frame / FPS).toFixed(3), ...extra });

  async function syncPage() {
    await page.evaluate((s) => {
      // step every CSS animation/transition to the fake clock
      const now = performance.now();
      for (const a of document.getAnimations()) {
        if (a.__v === undefined) { a.__v = now - (a.currentTime || 0); a.pause(); }
        a.currentTime = now - a.__v;
      }
      window.__demoSet(s);
    }, {
      step: st.step, total: TOTAL_STEPS, text: st.text, capT: (frame - st.capFrame) / FPS,
      cursor: { x: st.cursor.x, y: st.cursor.y, show: st.cursor.show, clickT: (frame - st.cursor.clickFrame) / FPS },
      card: { key: st.card.key, html: st.card.html, opacity: st.card.opacity, t: (frame - st.card.frame) / FPS },
    });
  }
  async function shot() {
    for (let tries = 0; ; tries++) {
      try { await syncPage(); break; } catch (e) {
        // a click just started a navigation: wait for the new page, then draw
        if (tries > 20) throw e;
        await page.waitForLoadState('load').catch(() => {});
        await page.waitForTimeout(200);
      }
    }
    // a screenshot taken while a click is changing the page can hang: give up on it, wait for the new page, redraw
    for (let tries = 0; ; tries++) {
      try { await page.screenshot({ path: path.join(OUT, `f${String(frame).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 90, timeout: 4000 }); break; } catch (e) {
        if (tries > 5) throw e;
        await page.waitForLoadState('load').catch(() => {});
        await page.waitForTimeout(300);
        await syncPage().catch(() => {});
      }
    }
    frame++;
    await page.clock.runFor(Math.round((frame * 1000) / FPS) - Math.round(((frame - 1) * 1000) / FPS));
  }
  async function hold(sec, each) {
    const n = Math.round(sec * FPS);
    for (let i = 0; i < n; i++) { if (each) await each(i / n, i); await shot(); }
  }
  const easeIO = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  function caption(step, text) { st.step = step; st.text = text; st.capFrame = frame; ev('step', { step }); }
  function card(key) { st.card.key = key; st.card.html = CARDS[key]; st.card.frame = frame; }
  async function fadeCard(to, sec) { const from = st.card.opacity; await hold(sec, (k) => { st.card.opacity = from + (to - from) * easeIO(k); }); st.card.opacity = to; }

  async function moveTo(x, y, sec = 0.6) {
    const { x: x0, y: y0 } = st.cursor;
    st.cursor.show = true;
    await hold(sec, (k) => { const e = easeIO(k); st.cursor.x = x0 + (x - x0) * e; st.cursor.y = y0 + (y - y0) * e; });
    st.cursor.x = x; st.cursor.y = y;
  }
  async function box(sel) {
    const b = await page.locator(sel).first().boundingBox();
    if (!b) throw new Error('not visible: ' + sel);
    return b;
  }
  async function scrollBy(dy, sec = 0.8) {
    const y0 = await page.evaluate(() => window.scrollY);
    await hold(sec, (k) => page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y0 + dy * easeIO(k)));
    await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), y0 + dy);
  }
  // scroll so the element's top sits at `frac` of the viewport height
  async function scrollToEl(sel, frac = 0.3, sec = 0.8) {
    const b = await box(sel);
    await scrollBy(b.y - VIEW.height * frac, sec);
  }
  async function tap(sel, { sec = 0.55, after = 0.25, dx = 0.5 } = {}) {
    const b = await box(sel);
    const x = b.x + Math.min(b.width * dx, VERT ? b.width / 2 : 60 + b.width * 0.15);
    const y = b.y + b.height / 2;
    await moveTo(x, y, sec);
    st.cursor.clickFrame = frame;
    ev('click');
    await shot();
    await page.mouse.click(x, y);
    await hold(after);
  }
  async function type(sel, text, cps = 22) {
    await tap(sel, { after: 0.1 });
    const perFrame = cps / FPS;
    let done = 0, acc = 0;
    while (done < text.length) {
      acc += perFrame;
      const n = Math.max(0, Math.floor(acc) - done);
      if (n) {
        const chunk = text.slice(done, done + n);
        for (const ch of chunk) { if (ch === '\n') await page.keyboard.press('Enter'); else await page.keyboard.insertText(ch); }
        done += n;
        ev('key');
      }
      await shot();
    }
    await hold(0.2);
  }
  async function goto(url) {
    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(150);
  }
  // follow a navigation started by a click, keeping the last frame on screen meanwhile
  async function waitNav(urlPart) {
    await page.waitForURL((u) => u.href.includes(urlPart), { timeout: 15000 });
    await page.waitForLoadState('load');
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(150);
    ev('page', { url: urlPart });
  }

  // =================== the story ===================
  const { Client } = require(path.join(ROOT, 'server/node_modules/pg'));
  const db = new Client({ connectionString: process.env.DB }); await db.connect();
  const crypto = require('crypto');
  async function payWebhook(userId) {
    const secret = process.env.WEBHOOK_SECRET;
    const body = JSON.stringify({ type: 'order.paid', data: { metadata: { user_id: String(userId) }, subscription_id: 'sub_demo_' + userId } });
    const id = 'msg_demo_' + Date.now(), ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
    const r = await fetch(API + '/api/polar/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + sig }, body });
    if (r.status !== 200) throw new Error('webhook ' + r.status);
  }

  await goto(SITE + '/');
  card('intro'); st.card.opacity = 1;
  ev('intro');
  await hold(2.6);
  await fadeCard(0, 0.5);

  // 1 — home page, scroll to pricing, pick Brand Starter
  caption(1, 'Go to sentryvo.com and choose a plan');
  await hold(1.2);
  await scrollToEl('#pricing .cg-plans', VERT ? 0.08 : 0.08, 1.6);
  await hold(0.5);
  const pick = '.cg-plan a[href="register.html?plan=brand_starter"]';
  await scrollToEl(pick, VERT ? 0.62 : 0.6, 0.8);
  await tap(pick, { after: 0.1 });
  await waitNav('register.html');

  // 2 — what you protect
  caption(2, 'Your plan is already chosen. Tell us what you sell');
  st.cursor.show = !VERT;
  await hold(0.8);
  await scrollToEl('#customer-type-field', VERT ? 0.3 : 0.3, 0.8);
  await tap('#customer-type-field label.chip:nth-of-type(4)');
  await hold(0.3);

  // 3 — account details
  caption(3, 'Add your name, email, phone and a password');
  await scrollToEl('#full-name', VERT ? 0.3 : 0.25, 0.7);
  await type('#full-name', DEMO.name);
  await type('#email', DEMO.email, 34);
  if (VERT) await scrollToEl('#mobile', 0.3, 0.5);
  await type('#mobile', DEMO.mobile, 26);
  await type('#password', DEMO.password, 30);

  // 4 — what to watch
  caption(4, 'Add your products and brand names to watch');
  await scrollToEl('#products', VERT ? 0.26 : 0.22, 0.8);
  await type('#products', DEMO.products, 30);
  await type('#aliases', DEMO.aliases, 30);

  // 5 — official links + confirmation
  caption(5, 'Add your official store link, then confirm');
  await scrollToEl('#original-links', VERT ? 0.3 : 0.25, 0.7);
  await type('#original-links', DEMO.links, 34);
  await scrollToEl('#not-adult', VERT ? 0.45 : 0.45, 0.7);
  await tap('#not-adult');
  await hold(0.3);
  await scrollToEl('#checkout-submit', VERT ? 0.55 : 0.55, 0.7);
  // no frames while the page leaves for checkout: a screenshot taken mid-navigation can hang
  await tap('#checkout-submit', { after: 0 });
  await waitNav('polar.sh');

  // 6 — payment (title card; the real account is marked paid by a signed webhook)
  st.step = 0; st.cursor.show = false;
  card('pay');
  await fadeCard(1, 0.4);
  ev('pay');
  const user = (await db.query('SELECT id, status FROM users WHERE email = $1', [DEMO.email.toLowerCase()])).rows[0];
  if (!user) throw new Error('account was not created');
  await payWebhook(user.id);
  const after = (await db.query('SELECT status FROM users WHERE id = $1', [user.id])).rows[0].status;
  if (after !== 'active') throw new Error('account not active after payment: ' + after);
  ev('paid');
  await hold(3.4);
  await goto(SITE + '/success.html');
  await fadeCard(0, 0.5);
  ev('page', { url: 'success' });

  // 7 — success
  caption(7, 'Done. Your account is active and the first scan starts');
  st.cursor.show = !VERT;
  await hold(2.6);

  // time skip: example results appear for this account
  card('later');
  await fadeCard(1, 0.5);
  ev('later');
  const now = Date.now();
  for (const [source, url, status, h, alias] of LEAKS) {
    const at = new Date(now - h * 3600e3);
    await db.query(`INSERT INTO leaks (user_id, url, title, source, matched_alias, status, found_at, reported_at, removed_at, report_count)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [user.id, url, alias + ' copy', source, alias, status, at, status === 'found' ? null : new Date(at.getTime() + 3600e3), status === 'removed' ? new Date(at.getTime() + 30 * 3600e3) : null, status === 'found' ? 0 : 1]);
  }
  await hold(2.2);
  await goto(SITE + '/login.html');
  await fadeCard(0, 0.5);

  // 8 — login + dashboard
  caption(8, 'Log in to see copies found, notices sent and removals');
  await type('#login-email', DEMO.email, 34);
  await type('#login-password', DEMO.password, 34);
  await tap('#login-submit', { after: 0 });
  await waitNav('dashboard.html');
  await hold(1.8);
  await scrollToEl('#activity-rows', VERT ? 0.2 : 0.18, 1.4);
  await hold(1.8);
  await scrollBy(VERT ? 380 : 260, 1.4);
  await hold(1.2);
  await scrollBy(-99999, 0.8);
  await page.locator('.dash-link[data-tab="takedowns"]').evaluate((e) => e.scrollIntoView({ block: 'nearest', inline: 'center' }));
  await tap('.dash-link[data-tab="takedowns"]', { after: 2.0 });

  // outro
  st.step = 0; st.cursor.show = false;
  card('outro');
  ev('outro');
  await fadeCard(1, 0.5);
  await hold(3.4);
  await db.end();

  fs.writeFileSync(path.join(OUT, 'events.json'), JSON.stringify({ duration: frame / FPS, events }, null, 1));
  console.log(`${frame} frames, ${(frame / FPS).toFixed(1)} s`);
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
