// ---------------- Homepage (corporate + glass) ----------------
// Header shadow on scroll, the scrolling list of sites, the example
// report's counters and the scroll reveals. The real free scan stays in
// script.js.

// Website chat (chat.js). It shows itself only when the server says the
// chat is on. Not on pages where people pay or set a password.
if (!/(checkout|success|failure|reset-password|forgot-password)/.test(location.pathname)) {
  const s = document.createElement('script');
  s.src = '/chat.js?v=1';
  s.defer = true;
  document.head.appendChild(s);
}

(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const hasIO = 'IntersectionObserver' in window;

  // Phone menu on pages that don't load script.js (checkout, success,
  // failure). script.js defines initFreeScan and handles the menu itself.
  if (typeof window.initFreeScan !== 'function') {
    const toggle = document.querySelector('.nav-toggle');
    const links = document.querySelector('.nav-links');
    if (toggle && links) {
      const setOpen = (open) => {
        links.classList.toggle('open', open);
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        toggle.textContent = open ? 'CLOSE' : 'MENU';
      };
      toggle.addEventListener('click', (e) => { e.stopPropagation(); setOpen(!links.classList.contains('open')); });
      document.addEventListener('click', (e) => { if (links.classList.contains('open') && !links.contains(e.target)) setOpen(false); });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
    }
  }

  // Header gets a stronger background once the page scrolls
  const header = document.querySelector('.site-header');
  const onScroll = () => header && header.classList.toggle('scrolled', scrollY > 10);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Seamless ticker: duplicate its content once
  const ticker = document.getElementById('cg-ticker');
  if (ticker) {
    const n = ticker.children.length;
    ticker.insertAdjacentHTML('beforeend', ticker.innerHTML);
    [...ticker.children].slice(n).forEach((c) => c.setAttribute('aria-hidden', 'true'));
  }

  // Example report numbers count up once
  if (!reduce) {
    document.querySelectorAll('.cg-count').forEach((el, i) => {
      const end = +el.dataset.n;
      const start = performance.now() + 500 + i * 150;
      const dur = 1400;
      el.textContent = '0';
      const tick = (now) => {
        const t = Math.min(1, Math.max(0, (now - start) / dur));
        el.textContent = Math.round(end * (1 - Math.pow(1 - t, 3)));
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  // "Run my free scan" scrolls up and puts the cursor in the scan box
  document.querySelectorAll('[data-focus-scan]').forEach((a) => a.addEventListener('click', (e) => {
    const input = document.getElementById('free-scan-input');
    if (!input) return;
    e.preventDefault();
    input.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
    setTimeout(() => input.focus({ preventScroll: true }), reduce ? 0 : 500);
  }));

  // Reveal on scroll
  const rvs = [...document.querySelectorAll('.rv')];
  if (hasIO && !reduce) {
    const io = new IntersectionObserver((es) => es.forEach((en) => {
      if (en.isIntersecting) { en.target.classList.remove('pending'); io.unobserve(en.target); }
    }), { rootMargin: '0px 0px -6% 0px' });
    rvs.forEach((el, i) => {
      if (el.getBoundingClientRect().top > innerHeight) {
        el.classList.add('pending');
        el.style.transitionDelay = (i % 4) * 70 + 'ms';
        io.observe(el);
      }
    });
    // Never leave anything hidden, e.g. when printing or jumping to an anchor
    setTimeout(() => rvs.forEach((el) => el.classList.remove('pending')), 6000);
  }
})();
