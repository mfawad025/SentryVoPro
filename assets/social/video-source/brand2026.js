// Shared runtime for the 2026 videos: #land switch, logo markup and renderAt(ms).
if (location.hash === '#land') document.body.classList.add('land');
window.LOGO = (spin) => `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="none" stroke="#EAF0FA" stroke-width="4.5"/><circle cx="32" cy="32" r="14.5" fill="none" stroke="#EAF0FA" stroke-width="4" opacity=".35"/><g class="${spin ? 'sw' : ''}"><path d="M32 32 L32 6 A26 26 0 0 1 54.5 19 Z" fill="#7FA3FF"/></g><circle cx="46" cy="42" r="3.2" fill="#EAF0FA"/><circle cx="32" cy="32" r="5" fill="#7FA3FF"/></svg>`;
document.querySelectorAll('[data-logo]').forEach((el) => { el.innerHTML = window.LOGO(el.dataset.logo === 'spin'); });
let anims = [];
const hooks = [];
window.onFrame = (fn) => hooks.push(fn);
window.renderAt = (ms) => {
  if (!anims.length) anims = document.getAnimations();
  for (const a of anims) { a.pause(); a.currentTime = ms; }
  hooks.forEach((fn) => fn(ms / 1000));
};
