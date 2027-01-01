document.addEventListener('DOMContentLoaded', () => {
  rememberReferral();
  rememberProspectRef();
  prefillReferralFields();
  // Mobile nav toggle
  const toggle = document.querySelector('.nav-toggle');
  const links = document.querySelector('.nav-links');
  if (toggle && links) {
    const setOpen = (open) => {
      links.classList.toggle('open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.textContent = open ? 'CLOSE' : 'MENU';
    };
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(!links.classList.contains('open'));
    });
    links.querySelectorAll('a').forEach(a => a.addEventListener('click', () => setOpen(false)));
    // Tapping the dimmed page behind the menu, or pressing Escape, closes it.
    document.addEventListener('click', (e) => {
      if (!links.classList.contains('open')) return;
      const onBackdrop = e.target === links && e.offsetY > links.clientHeight;
      if (onBackdrop || !links.contains(e.target)) setOpen(false);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  }

  // FAQ accordion
  document.querySelectorAll('.faq-item').forEach(item => {
    const q = item.querySelector('.faq-q');
    if (!q) return;
    q.addEventListener('click', () => {
      const isOpen = item.classList.contains('open');
      document.querySelectorAll('.faq-item.open').forEach(i => i !== item && i.classList.remove('open'));
      item.classList.toggle('open', !isOpen);
    });
  });

  initScanDemo();
  initRegisterForm();
  initFreeScan();
});

// ---------------- Partner referrals ----------------
// A partner's link looks like https://www.sentryvo.com/?aff=CODE. The code
// is kept here and sent with the sign-up; the server saves it on the account
// (users.referral_code), so referrals don't depend on the payment provider.
const REFERRAL_KEY = 'sv_referral';
const REFERRAL_DAYS = 60; // the 60-day referral window
const REFERRAL_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function rememberReferral() {
  const code = new URLSearchParams(window.location.search).get('aff');
  if (!code || !REFERRAL_PATTERN.test(code)) return;
  try { localStorage.setItem(REFERRAL_KEY, JSON.stringify({ code, at: Date.now() })); } catch (e) { /* storage blocked */ }
}

function getReferralCode() {
  try {
    const saved = JSON.parse(localStorage.getItem(REFERRAL_KEY) || 'null');
    if (saved && REFERRAL_PATTERN.test(saved.code) && Date.now() - saved.at < REFERRAL_DAYS * 86400000) return saved.code;
  } catch (e) { /* storage blocked or bad value */ }
  return '';
}

// Sign-up forms have an optional "Referral code" box; fill it in when the
// visitor arrived through a partner's link.
function prefillReferralFields() {
  document.querySelectorAll('[data-referral-field]').forEach((input) => {
    if (!input.value) input.value = getReferralCode();
  });
}

// The code to send with a sign-up: what the visitor typed, else the tracked one.
function referralCodeFor(form) {
  const typed = form.querySelector('[data-referral-field]')?.value.trim() || '';
  if (typed) return REFERRAL_PATTERN.test(typed) ? typed : null;
  return getReferralCode();
}

// ---------------- Outreach emails ----------------
// Links in SentryVo's outreach emails look like
// https://www.sentryvo.com/?scan=NAME&ref=prospect-12#free-scan-input: the
// free scan box is filled in with their name, and the ref is kept (60 days)
// so a later sign-up is credited to that email.
const PROSPECT_KEY = 'sv_prospect_ref';
function rememberProspectRef() {
  const ref = new URLSearchParams(window.location.search).get('ref');
  if (!ref || !/^prospect-\d{1,9}$/.test(ref)) return;
  try { localStorage.setItem(PROSPECT_KEY, JSON.stringify({ ref, at: Date.now() })); } catch (e) { /* storage blocked */ }
}
function getProspectRef() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROSPECT_KEY) || 'null');
    if (saved && /^prospect-\d{1,9}$/.test(saved.ref) && Date.now() - saved.at < 60 * 86400000) return saved.ref;
  } catch (e) { /* storage blocked or bad value */ }
  return '';
}

// ---------------- What the customer protects ----------------
// Same keys and examples as CUSTOMER_TYPES in server/constants.js.
window.SENTRYVO_CUSTOMER_TYPES = {
  course_ebook: { label: 'Courses or ebooks', productsExample: 'Photo Editing Masterclass, Lightroom Basics Ebook', namesExample: 'YourBrand, yourusername' },
  photo_art: { label: 'Photography or art', productsExample: 'Northern Lights Series, Wedding Preset Pack', namesExample: 'YourStudio, yourusername' },
  other_digital: { label: 'Other digital products (templates, presets, software)', productsExample: 'Lightroom Preset Pack, Notion Planner Template', namesExample: 'YourBrand, yourusername' },
  brand_store: { label: 'Brand or online store', productsExample: 'Linen Tote Bag, Vitamin C Serum', namesExample: 'YourBrand, yourstore' },
};

// ---------------- Registration + Lemon Squeezy checkout flow ----------------
// Point this at your deployed backend (see /server/README.md).
// Use http://localhost:4242 while testing locally.
const SENTRYVO_BACKEND_URL ='https://api.sentryvo.com';

function initRegisterForm() {
  const form = document.getElementById('order-form');
  if (!form) return;

  const statusEl = document.getElementById('checkout-status');
  const submitBtn = document.getElementById('checkout-submit');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();

    const plan = form.querySelector('#plan-select').value; // 'starter' | 'pro' | 'studio' (server/plans.js)
    const name = form.querySelector('#full-name').value.trim();
    const email = form.querySelector('#email').value.trim();
    const mobile = form.querySelector('#mobile').value.trim();
    const password = form.querySelector('#password').value;
    const aliasesRaw = form.querySelector('#aliases')?.value.trim() || '';
    const aliases = aliasesRaw ? aliasesRaw.split(',').map((a) => a.trim()).filter(Boolean) : [];
    const productsRaw = form.querySelector('#products')?.value.trim() || '';
    const products = productsRaw ? productsRaw.split(',').map((a) => a.trim()).filter(Boolean) : [];
    const originalLinksRaw = form.querySelector('#original-links')?.value.trim() || '';
    const originalLinks = originalLinksRaw ? originalLinksRaw.split('\n').map((l) => l.trim()).filter(Boolean) : [];

    const customerType = form.querySelector('input[name="customer-type"]:checked')?.value || '';
    const platforms = Array.from(form.querySelectorAll('.sell-platform:checked')).map((cb) => cb.value);
    if (form.querySelector('#sell-other-checkbox')?.checked) {
      const otherName = form.querySelector('#sell-other-name')?.value.trim();
      if (otherName) platforms.push(otherName);
    }
    const notAdult = !!form.querySelector('#not-adult')?.checked;

    if (!name || !email || !mobile || !password) return;
    const referralCode = referralCodeFor(form);
    if (referralCode === null) {
      if (statusEl) { statusEl.textContent = 'That referral code doesn\'t look right. Use letters, numbers, - or _, or leave it empty.'; statusEl.style.color = 'var(--rust)'; }
      return;
    }
    if (!customerType) {
      if (statusEl) { statusEl.textContent = 'Choose what you want to protect.'; statusEl.style.color = 'var(--rust)'; }
      return;
    }
    if (!notAdult) {
      if (statusEl) { statusEl.textContent = 'Please confirm your content is not adult content. SentryVo does not protect adult content.'; statusEl.style.color = 'var(--rust)'; }
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating account…';
    if (statusEl) statusEl.textContent = '';

    try {
      const res = await fetch(`${SENTRYVO_BACKEND_URL}/api/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan, customerType, platforms, notAdult, name, email, mobile, password, products, aliases, originalLinks, referralCode, prospectRef: getProspectRef() }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Registration could not be started');
      }
      const { checkoutUrl } = await res.json();

      const resultPanel = document.getElementById('order-result');
      if (resultPanel) {
        document.getElementById('ref-code-value').textContent = 'Account created';
        const planNames = { creator: 'Creator', brand_starter: 'Brand Starter', brand_growth: 'Brand Growth', starter: 'Starter', pro: 'Pro', studio: 'Studio' };
        document.getElementById('order-summary').textContent = `${planNames[plan] || plan} plan — redirecting to secure checkout…`;
        resultPanel.classList.remove('hidden');
      }

      // The payment provider's hosted checkout (billing.js on the server).
      window.location.href = checkoutUrl;
    } catch (err) {
      console.error('Registration/checkout error:', err);
      if (statusEl) {
        statusEl.textContent = err.message || 'Could not reach the server. Please try again in a moment.';
        statusEl.style.color = 'var(--rust)';
      }
      submitBtn.disabled = false;
      submitBtn.textContent = 'Continue to Checkout';
    }
  });
}

// ---------------- Free scan tool (hero) ----------------
function initFreeScan() {
  const btn = document.getElementById('free-scan-btn');
  const input = document.getElementById('free-scan-input');
  const note = document.getElementById('free-scan-note');
  const resultsBox = document.getElementById('free-scan-results');
  if (!btn || !input || !resultsBox) {
    // The instant free scan was replaced by free scan reports. Links in
    // older outreach emails (/?scan=NAME) now open the request form with
    // the name filled in.
    const qs = new URLSearchParams(window.location.search);
    const name = qs.get('scan');
    if (name && document.querySelector('.cg-request-box')) {
      const ref = qs.get('ref');
      location.replace('free-brand-check.html?brand=' + encodeURIComponent(name.slice(0, 60)) + (ref && /^prospect-\d{1,9}$/.test(ref) ? '&ref=' + ref : ''));
    }
    return;
  }
  const siteInput = document.getElementById('free-scan-site');
  const modeInputs = document.querySelectorAll('input[name="scan-mode"]');
  const mode = () => (document.querySelector('input[name="scan-mode"]:checked') || {}).value || 'digital';
  const NOTES = {
    digital: 'Searches Google, Telegram and file-sharing sites for free copies. No card needed.',
    brand: 'Searches Amazon, eBay, Walmart, Etsy, AliExpress, Temu, Google Shopping and other shops for listings using your brand name, plus Instagram, Facebook, TikTok and X accounts using it.',
  };
  function syncMode() {
    const brand = mode() === 'brand';
    input.placeholder = brand ? 'Your brand name' : 'Course, ebook or product title';
    if (siteInput) siteInput.classList.toggle('hidden', !brand);
    if (note && !input.disabled) note.textContent = NOTES[mode()];
  }
  modeInputs.forEach((r) => r.addEventListener('change', syncMode));

  // The server is what actually enforces one scan per visitor; this flag
  // just shows returning visitors the right state without a wasted request.
  const USED_KEY = 'sv_free_scan_used';
  const markUsed = () => {
    input.disabled = true;
    btn.disabled = true;
    btn.textContent = 'Scan Used';
    const site = document.getElementById('free-scan-site');
    if (site) site.disabled = true;
    document.querySelectorAll('input[name="scan-mode"]').forEach((r) => { r.disabled = true; });
    if (note) note.innerHTML = 'You have used your free scan. <a href="register.html" style="color:var(--rust);">Get full protection</a>, or ask for a <a href="free-brand-check.html" style="color:var(--rust);">free brand check</a> by a person.';
  };
  // Arrived from an outreach email: fill in their name.
  const prefill = new URLSearchParams(window.location.search).get('scan');
  if (prefill && !input.value) input.value = prefill.slice(0, 60);
  if (new URLSearchParams(window.location.search).get('mode') === 'brand') {
    const r = document.querySelector('input[name="scan-mode"][value="brand"]');
    if (r) r.checked = true;
  }
  syncMode();
  // The server decides whether a visitor still has a free scan (it can give
  // everyone a new one, see FREE_SCAN_ROUND), so an old browser flag no
  // longer blocks the box; it is only cleared here.
  try { localStorage.removeItem(USED_KEY); } catch (e) { /* storage blocked */ }

  async function runScan() {
    if (btn.disabled) return;
    const alias = input.value.trim();
    const brandMode = mode() === 'brand';
    if (alias.length < 2) {
      resultsBox.classList.remove('hidden');
      resultsBox.innerHTML = `<p style="color:var(--rust); font-size:.85rem; margin:0;">${brandMode ? 'Enter your brand name to scan.' : 'Enter a product title or creator name to scan.'}</p>`;
      return;
    }

    btn.disabled = true;
    const originalLabel = btn.textContent;
    let used = false;
    btn.textContent = 'Scanning…';
    resultsBox.classList.remove('hidden');
    resultsBox.innerHTML = `<p style="color:var(--text-low); font-size:.85rem; margin:0;">${brandMode ? 'Searching marketplaces and shops' : 'Searching the web'} for "${escapeHtml(alias)}"…</p>`;

    try {
      const res = await fetch(`${SENTRYVO_BACKEND_URL}/api/scan/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include', // carries the cookie that marks the free scan as used
        body: JSON.stringify(brandMode ? { alias, mode: 'brand', website: siteInput ? siteInput.value.trim() : '' } : { alias }),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        if (data.alreadyUsed) used = true;
        resultsBox.innerHTML = `<p style="color:var(--rust); font-size:.85rem; margin:0;">${escapeHtml(data.error || 'Scan failed — please try again shortly.')}</p>`;
        if (data.alreadyUsed) resultsBox.innerHTML += `<a href="register.html" class="btn btn-primary" style="margin-top:14px; display:inline-flex;">Get Full Protection</a>`;
        return;
      }
      used = true;

      if (data.mode === 'brand') {
        showBrandResults(data, alias);
        return;
      }

      if (!data.results || !data.results.length) {
        resultsBox.innerHTML = `
          <p style="color:var(--teal); font-size:.9rem; margin:0 0 4px;">No unauthorised copies found in a quick scan of "${escapeHtml(alias)}".</p>
          <p style="color:var(--text-low); font-size:.78rem; margin:0;">This instant scan searches Google and file-sharing sites once. It does not check Amazon, eBay, Etsy or social media.</p>
          <p style="font-size:.82rem; margin:8px 0 0;">Selling a brand or physical products? <a href="free-brand-check.html" style="color:var(--rust); font-weight:600;">Get a free brand check</a>: we look at marketplaces and social media by hand and email you a report.</p>
          ${signupFormHtml()}`;
        wireSignup();
        return;
      }

      const rows = data.results
        .map(
          (r) => `
          <div style="padding:10px 0; border-top:1px solid var(--line-soft);">
            <a href="${escapeAttr(safeUrl(r.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--text-hi); font-size:.85rem; word-break:break-all;">${escapeHtml(r.title || r.url)}</a>
            <div style="color:var(--text-low); font-size:.74rem; word-break:break-all; margin-top:2px;">${escapeHtml(shortPageAddress(r.url))}</div>
          </div>`
        )
        .join('');

      const moreNote =
        data.totalFound > data.results.length
          ? `<p style="color:var(--text-low); font-size:.78rem; margin-top:10px;">+ ${data.totalFound - data.results.length} more found. Leave your email below for the full list, or sign up for automatic takedowns.</p>`
          : '';

      resultsBox.innerHTML = `
        <p style="color:var(--coral); font-size:.85rem; margin:0 0 4px; font-weight:600;">${data.totalFound} page(s) found that name "${escapeHtml(alias)}":</p>
        ${rows}
        ${moreNote}
        <a href="register.html" class="btn btn-primary" style="margin-top:14px; display:inline-flex;">Get Full Protection</a>
        ${signupFormHtml()}
      `;
      wireSignup();
    } catch (err) {
      console.error('Free scan error:', err);
      resultsBox.innerHTML = `<p style="color:var(--rust); font-size:.85rem; margin:0;">Could not reach the scan server. Please try again in a moment.</p>`;
    } finally {
      if (used) {
        markUsed();
      } else {
        btn.disabled = false;
        btn.textContent = originalLabel;
      }
    }
  }

  // Brand scan: listings that use the brand name. Never called "fake" here:
  // many are genuine resellers, and only a person can tell.
  function showBrandResults(data, alias) {
    const checkLink = `free-brand-check.html?brand=${encodeURIComponent(alias)}`;
    const social = data.social || [];
    const socialHtml = social.length ? `
      <div style="margin-top:14px; padding-top:12px; border-top:1px solid var(--line-soft);">
        <p style="color:var(--text-hi); font-size:.86rem; margin:0 0 6px; font-weight:600;">${data.socialFound} social media account(s) using "${escapeHtml(alias)}" in their name:</p>
        ${social.map((r) => `<div style="font-size:.84rem; padding:3px 0;"><a href="${escapeAttr(safeUrl(r.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--text-hi);">@${escapeHtml(r.handle)}</a> <span style="color:var(--text-low);">· ${escapeHtml(r.site)}</span></div>`).join('')}
        <p style="color:var(--text-low); font-size:.76rem; margin:6px 0 0;">If any of these aren't yours, they may be pretending to be your brand.</p>
      </div>` : '';
    const checkCta = `<a href="${escapeAttr(checkLink)}" class="btn btn-primary" style="margin-top:14px; display:inline-flex;">Get a free brand check</a>`;
    if (!data.results || !data.results.length) {
      resultsBox.innerHTML = `
        <p style="color:var(--text-hi); font-size:.9rem; margin:0 0 4px; font-weight:600;">No marketplace listings using "${escapeHtml(alias)}" showed up in this quick search.</p>
        <p style="color:var(--text-low); font-size:.78rem; margin:0;">This search only sees what Google lists. Many TikTok Shop, Temu, Shopee and social media listings, and copies that don't use your brand name, don't show up here.</p>
        <p style="font-size:.82rem; margin:8px 0 0;">If you know copies exist, a person can look for them: free, by email within 1 to 2 business days.</p>
        ${socialHtml}
        ${checkCta}`;
      return;
    }
    const rows = data.results.map((r) => `
      <div style="padding:10px 0; border-top:1px solid var(--line-soft);">
        <a href="${escapeAttr(safeUrl(r.url))}" target="_blank" rel="noopener noreferrer" style="color:var(--text-hi); font-size:.85rem; word-break:break-word;">${escapeHtml(r.title || r.url)}</a>
        <div style="color:var(--text-low); font-size:.74rem; margin-top:2px;">${escapeHtml(r.site)}${r.price ? ' · ' + escapeHtml(r.price) : ''}</div>
      </div>`).join('');
    const more = data.totalFound > data.results.length ? ` + ${data.totalFound - data.results.length} more` : '';
    resultsBox.innerHTML = `
      <p style="color:var(--text-hi); font-size:.88rem; margin:0 0 4px; font-weight:600;">${data.totalFound} listing(s) found using "${escapeHtml(alias)}" on ${escapeHtml((data.sites || []).join(', '))}:</p>
      ${rows}
      <p style="color:var(--text-low); font-size:.78rem; margin-top:10px;">Showing 3${more}. This doesn't mean they're fake: many may be genuine resellers. A free brand check tells you which look unauthorised or copied, and how to remove them.</p>
      ${socialHtml}
      ${checkCta}`;
  }

  // Optional: the visitor leaves their email to get the full list and
  // help with removal. Creates a prospect for the admin; nothing is sent
  // automatically.
  function signupFormHtml() {
    return `
      <form id="free-scan-signup" style="margin-top:16px; padding-top:14px; border-top:1px solid var(--line-soft);">
        <label for="free-scan-email" style="display:block; font-size:.82rem; color:var(--text-hi); font-weight:600; margin-bottom:6px;">Email me the full list and how to get these removed</label>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <input type="email" id="free-scan-email" placeholder="you@example.com" autocomplete="email" required style="flex:1 1 200px; min-width:0;">
          <button type="submit" class="btn btn-teal">Send</button>
        </div>
        <label style="display:flex; gap:8px; align-items:flex-start; font-size:.74rem; color:var(--text-low); margin-top:8px; font-weight:400;">
          <input type="checkbox" id="free-scan-consent" style="margin-top:2px; flex:none;">
          <span>I agree that SentryVo may email me about these results. One person reads it and replies; unsubscribe any time. <a href="privacy.html" style="color:inherit;">Privacy</a></span>
        </label>
        <p id="free-scan-signup-msg" style="font-size:.8rem; margin:8px 0 0;"></p>
      </form>`;
  }

  function wireSignup() {
    const form = document.getElementById('free-scan-signup');
    if (!form) return;
    const msg = document.getElementById('free-scan-signup-msg');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('free-scan-email').value.trim();
      const consent = document.getElementById('free-scan-consent').checked;
      msg.style.color = 'var(--rust)';
      if (!consent) { msg.textContent = 'Tick the box so we may email you.'; return; }
      const submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      try {
        const res = await fetch(`${SENTRYVO_BACKEND_URL}/api/scan/free/signup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email, consent: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not save your email — please try again.');
        form.innerHTML = `<p style="color:var(--teal); font-size:.85rem; margin:0;">Thanks. We'll email you at ${escapeHtml(email)} about these results.</p>`;
      } catch (err) {
        msg.textContent = err.message;
        submit.disabled = false;
      }
    });
  }

  btn.addEventListener('click', runScan);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runScan();
  });
}

// "https://www.fapello.com/kitsykat/" -> "fapello.com/kitsykat": the exact page, not just the site.
function shortPageAddress(url) {
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^www\./, '') + u.pathname + u.search).replace(/\/$/, '');
  } catch (e) {
    return String(url || '');
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(str) {
  return escapeHtml(str);
}
// Only http(s) links are clickable — blocks javascript: and data: URLs
// coming from scraped search results.
function safeUrl(url) {
  return /^https?:\/\//i.test(String(url || '')) ? String(url) : '#';
}

// ---------------- Live scan-to-takedown demo cycle ----------------
function initScanDemo() {
  const rows = document.querySelectorAll('[data-demo-row]');
  if (!rows.length) return;

  const stages = ['found', 'sent', 'removed'];
  const dotEl = (row) => row.querySelector('.dot');
  const badgeEl = (row) => row.querySelector('.badge');

  const stageLabel = { found: 'Copy Found', sent: 'DMCA Sent', removed: 'Removed' };

  let tick = 0;
  setInterval(() => {
    tick++;
    rows.forEach((row, i) => {
      const stageIndex = (tick + i) % stages.length;
      const stage = stages[stageIndex];
      const dot = dotEl(row);
      const badge = badgeEl(row);
      if (dot) {
        dot.className = 'dot ' + stage;
      }
      if (badge) {
        badge.className = 'badge ' + stage;
        badge.textContent = stageLabel[stage];
      }
    });
  }, 2200);
}
