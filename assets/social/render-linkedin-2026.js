const { chromium } = require('playwright');
const out = process.argv[2] || __dirname + '/out'; require('fs').mkdirSync(out, { recursive: true });
const C = { navy: '#0E1A2B', navy2: '#16243A', paper: '#F3F5F9', cobalt: '#2556E8', cobaltL: '#6E95FF', teal: '#0B8F7C', tealL: '#2FCFB4', amber: '#C77A12', amberL: '#F2A33A', ink2: '#4C5A6E' };
const font = '<link href="https://fonts.googleapis.com/css2?family=Unbounded:wght@600;700;800&family=Instrument+Sans:wght@500;600;700&family=Martian+Mono:wght@400;500&display=swap" rel="stylesheet">';
const mark = (fg, ac, dot = fg) => `<svg viewBox="0 0 64 64" width="100%" height="100%"><circle cx="32" cy="32" r="26" fill="none" stroke="${fg}" stroke-width="4.5"/><circle cx="32" cy="32" r="14.5" fill="none" stroke="${fg}" stroke-width="4" opacity=".35"/><path d="M32 32 L32 6 A26 26 0 0 1 54.5 19 Z" fill="${ac}"/><circle cx="46" cy="42" r="3.2" fill="${dot}"/><circle cx="32" cy="32" r="5" fill="${ac}"/></svg>`;
function radar(size, dark) {
  const c = size / 2, R = c - 4, ln = dark ? '#EAF0F8' : C.navy, ac = dark ? C.cobaltL : C.cobalt;
  let s = `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><defs><radialGradient id="g"><stop offset="0" stop-color="${ac}" stop-opacity=".14"/><stop offset="1" stop-color="${ac}" stop-opacity="0"/></radialGradient></defs><circle cx="${c}" cy="${c}" r="${R}" fill="url(#g)"/>`;
  [1, .75, .5, .25].forEach(k => s += `<circle cx="${c}" cy="${c}" r="${R * k}" fill="none" stroke="${ln}" stroke-opacity=".12" stroke-width="1.5"/>`);
  for (let i = 0; i < 72; i++) { const a = i / 72 * 2 * Math.PI, l = i % 6 ? 5 : 12; s += `<line x1="${c + Math.cos(a) * R}" y1="${c + Math.sin(a) * R}" x2="${c + Math.cos(a) * (R - l)}" y2="${c + Math.sin(a) * (R - l)}" stroke="${ln}" stroke-opacity=".16"/>`; }
  const a0 = -125 * Math.PI / 180, a1 = -55 * Math.PI / 180;
  for (let i = 0; i < 30; i++) { const t0 = a0 + (a1 - a0) * i / 30, t1 = a0 + (a1 - a0) * (i + 1) / 30; s += `<path d="M${c} ${c} L${c + Math.cos(t0) * R} ${c + Math.sin(t0) * R} A${R} ${R} 0 0 1 ${c + Math.cos(t1) * R} ${c + Math.sin(t1) * R} Z" fill="${ac}" fill-opacity="${(0.2 * i / 30).toFixed(3)}"/>`; }
  s += `<line x1="${c}" y1="${c}" x2="${c + Math.cos(a1) * R}" y2="${c + Math.sin(a1) * R}" stroke="${ac}" stroke-width="2.5" stroke-linecap="round"/>`;
  const cols = dark ? [C.cobaltL, C.amberL, C.tealL] : [C.cobalt, C.amber, C.teal];
  [[-75, .62, 0], [20, .5, 1], [140, .4, 2]].forEach(([deg, r, k]) => { const a = deg * Math.PI / 180, x = c + Math.cos(a) * R * r, y = c + Math.sin(a) * R * r; s += `<circle cx="${x}" cy="${y}" r="${size / 34}" fill="${cols[k]}" fill-opacity=".18"/><circle cx="${x}" cy="${y}" r="${size / 90}" fill="${cols[k]}"/>`; });
  return s + `<circle cx="${c}" cy="${c}" r="${size / 70}" fill="${ac}"/></svg>`;
}
const page = (w, h, bg, body) => `<!doctype html><html><head><meta charset="utf-8">${font}<style>*{margin:0;box-sizing:border-box}body{width:${w}px;height:${h}px;overflow:hidden;background:${bg};position:relative;font-family:'Instrument Sans',sans-serif}</style></head><body>${body}</body></html>`;

(async () => {
  const b = await chromium.launch();
  const shot = async (name, w, h, html, scale = 1) => { const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale }); await p.setContent(html, { waitUntil: 'networkidle' }); await p.evaluate(() => document.fonts.ready); await p.screenshot({ path: `${out}/${name}` }); await p.close(); };

  // Profile picture: navy square, light mark with cobalt sweep (LinkedIn crops to a circle in some places)
  const logo = (bg, fg, ac) => page(400, 400, bg, `<div style="position:absolute;inset:0;background:radial-gradient(260px 260px at 50% 45%, ${ac}22, transparent 70%)"></div><div style="position:absolute;left:80px;top:80px;width:240px;height:240px">${mark(fg, ac)}</div>`);
  await shot('linkedin-profile-navy-400.png', 400, 400, logo(C.navy, '#EAF0F8', C.cobaltL), 1);
  await shot('linkedin-profile-white-400.png', 400, 400, logo('#FFFFFF', C.navy, C.cobalt), 1);

  // Cover: 1128x191 (exported at 2x). Company logo overlaps the bottom-left, so the left ~300px stays quiet.
  const cover = (dark) => {
    const ink = dark ? '#EAF0F8' : C.navy, mid = dark ? '#9DABC0' : C.ink2, ac = dark ? C.cobaltL : C.cobalt, bg = dark ? C.navy : C.paper;
    const chip = (t, col) => `<span style="display:inline-flex;align-items:center;gap:7px;font:600 11.5px/1 'Instrument Sans';color:${ink};background:${dark ? 'rgba(234,240,248,.06)' : '#fff'};border:1px solid ${dark ? 'rgba(234,240,248,.12)' : 'rgba(14,26,43,.10)'};border-radius:999px;padding:6px 11px"><i style="width:7px;height:7px;border-radius:50%;background:${col}"></i>${t}</span>`;
    return page(1128, 191, bg, `
      <div style="position:absolute;inset:0;background:radial-gradient(500px 260px at 88% 50%, ${ac}1f, transparent 70%)"></div>
      <div style="position:absolute;inset:0;background-image:linear-gradient(${dark ? 'rgba(234,240,248,.04)' : 'rgba(14,26,43,.04)'} 1px,transparent 1px),linear-gradient(90deg,${dark ? 'rgba(234,240,248,.04)' : 'rgba(14,26,43,.04)'} 1px,transparent 1px);background-size:24px 24px;mask-image:linear-gradient(90deg,transparent 0,#000 40%)"></div>
      <div style="position:absolute;right:-20px;top:-55px">${radar(300, dark)}</div>
      <div style="position:absolute;left:318px;top:34px;width:640px">
        <div style="font:500 10px/1 'Martian Mono';letter-spacing:.24em;text-transform:uppercase;color:${ac};display:flex;align-items:center;gap:10px"><span style="width:22px;height:1.5px;background:${ac}"></span>Brand &amp; content protection</div>
        <div style="margin-top:11px;font:700 27px/1.08 Unbounded;letter-spacing:-.02em;color:${ink}">Find copies daily.<br><span style="color:${ac}">Takedowns, filed for you.</span></div>
        <div style="margin-top:14px;display:flex;gap:7px;flex-wrap:wrap">${chip('DMCA takedowns', dark ? C.cobaltL : C.cobalt)}${chip('Fake accounts', dark ? C.amberL : C.amber)}${chip('Counterfeits', dark ? C.amberL : C.amber)}${chip('Google removal', dark ? C.tealL : C.teal)}</div>
      </div>
      <div style="position:absolute;right:350px;bottom:16px;display:none;font:500 10.5px/1 'Martian Mono';letter-spacing:.12em;color:${mid}">www.sentryvo.com</div>`);
  };
  await shot('linkedin-cover-light-1128x191@2x.png', 1128, 191, cover(false), 2);
  await shot('linkedin-cover-navy-1128x191@2x.png', 1128, 191, cover(true), 2);
  // Preview of how LinkedIn overlays the logo on the cover
  await b.close();
})();
