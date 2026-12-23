// LinkedIn images in the Dec 2026 "corporate + glass" look (navy, blue/teal glow,
// frosted glass, IBM Plex). Run: node assets/social/render-linkedin-glass.js [outDir]
const { chromium } = require('playwright');
const out = process.argv[2] || __dirname + '/out'; require('fs').mkdirSync(out, { recursive: true });
const font = '<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500&display=swap" rel="stylesheet">';
const mark = (fg, ac) => `<svg viewBox="0 0 64 64" width="100%" height="100%"><circle cx="32" cy="32" r="26" fill="none" stroke="${fg}" stroke-width="4.5"/><circle cx="32" cy="32" r="14.5" fill="none" stroke="${fg}" stroke-width="4" opacity=".35"/><path d="M32 32 L32 6 A26 26 0 0 1 54.5 19 Z" fill="${ac}"/><circle cx="46" cy="42" r="3.2" fill="${fg}"/><circle cx="32" cy="32" r="5" fill="${ac}"/></svg>`;
const base = `*{margin:0;box-sizing:border-box}body{overflow:hidden;background:#0A1630;position:relative;font-family:'IBM Plex Sans',sans-serif;color:#EAF0FA}
.blob{position:absolute;border-radius:50%;filter:blur(70px);pointer-events:none}
.grid{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px)}
.glass{background:linear-gradient(160deg,rgba(255,255,255,.14),rgba(255,255,255,.04));border:1px solid rgba(255,255,255,.18);box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 20px 40px -20px rgba(0,0,0,.6);backdrop-filter:blur(18px)}
.grad{background:linear-gradient(90deg,#9DB8FF,#5FE3C0);-webkit-background-clip:text;background-clip:text;color:transparent}`;
const page = (w, h, body) => `<!doctype html><html><head><meta charset="utf-8">${font}<style>${base}body{width:${w}px;height:${h}px}</style></head><body>${body}</body></html>`;

(async () => {
  const b = await chromium.launch();
  const shot = async (name, w, h, html, scale) => { const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale }); await p.setContent(html, { waitUntil: 'networkidle' }); await p.evaluate(() => document.fonts.ready); await p.screenshot({ path: `${out}/${name}` }); await p.close(); };

  // Profile picture (400x400; LinkedIn shows it as a circle in many places, so the mark stays centred).
  await shot('linkedin-profile-glass-400.png', 400, 400, page(400, 400, `
    <div class="blob" style="width:300px;height:280px;left:-90px;top:-80px;background:#1D4ED8;opacity:.75"></div>
    <div class="blob" style="width:260px;height:240px;right:-90px;bottom:-80px;background:#0E9F8A;opacity:.5"></div>
    <div class="grid" style="background-size:28px 28px;-webkit-mask-image:radial-gradient(circle at 50% 50%,#000 30%,transparent 72%)"></div>
    <div class="glass" style="position:absolute;left:90px;top:90px;width:220px;height:220px;border-radius:56px;display:grid;place-items:center">
      <div style="width:150px;height:150px">${mark('#EAF0FA', '#7FA3FF')}</div>
    </div>`), 1);

  // Cover 1128x191 (exported at 2x). The page logo covers the bottom-left, so the text starts at 318px.
  const chip = (t, c) => `<span class="glass" style="display:inline-flex;align-items:center;gap:7px;font:500 11.5px/1 'IBM Plex Sans';color:#EAF0FA;border-radius:999px;padding:6px 11px;box-shadow:none"><i style="width:7px;height:7px;border-radius:50%;background:${c}"></i>${t}</span>`;
  const row = (u, s, c) => `<div style="display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-top:1px solid rgba(255,255,255,.09);font:500 9.5px/1.2 'IBM Plex Mono';color:#DCE5F5"><span>${u}</span><span style="font:600 8.5px/1.2 'IBM Plex Sans';letter-spacing:.06em;color:${c}">${s}</span></div>`;
  await shot('linkedin-cover-glass-1128x191@2x.png', 1128, 191, page(1128, 191, `
    <div class="blob" style="width:520px;height:300px;left:120px;top:-170px;background:#1D4ED8;opacity:.6"></div>
    <div class="blob" style="width:420px;height:260px;right:120px;bottom:-170px;background:#0E9F8A;opacity:.45"></div>
    <div class="grid" style="background-size:24px 24px;-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 35%,#000 80%,transparent)"></div>
    <div style="position:absolute;left:318px;top:30px;width:520px">
      <div style="font:600 10px/1 'IBM Plex Sans';letter-spacing:.2em;text-transform:uppercase;color:#7FA3FF;display:flex;align-items:center;gap:8px"><i style="width:7px;height:7px;border-radius:50%;background:#10B981;box-shadow:0 0 0 4px rgba(16,185,129,.2)"></i>Brand &amp; content protection</div>
      <div style="margin-top:10px;font:600 25px/1.12 'IBM Plex Sans';letter-spacing:-.02em;color:#fff">Protect your products and brand<br>from <span class="grad">copies, fakes and counterfeits.</span></div>
      <div style="margin-top:13px;display:flex;gap:7px;flex-wrap:wrap">${chip('DMCA takedowns', '#7FA3FF')}${chip('Google removal', '#5FE3C0')}${chip('Fake accounts', '#F7C47A')}${chip('Counterfeits', '#F7C47A')}</div>
    </div>
    <div class="glass" style="position:absolute;right:40px;top:26px;width:236px;border-radius:12px;padding:11px 14px 6px">
      <div style="display:flex;justify-content:space-between;align-items:center;font:600 10.5px/1 'IBM Plex Sans';margin-bottom:7px"><span>Scanning every 6 hours</span><span style="color:#5FE3C0;display:flex;align-items:center;gap:5px"><i style="width:6px;height:6px;border-radius:50%;background:#10B981"></i>Active</span></div>
      ${row('copy.example/serum', 'REMOVED', '#5FE3C0')}${row('t.me/s/dupes', 'NOTICE SENT', '#F7C47A')}${row('shop.example/item', 'FOUND', '#AFC4FF')}
    </div>
    <div style="position:absolute;right:40px;bottom:14px;font:500 10px/1 'IBM Plex Mono';letter-spacing:.1em;color:#9FB0CC">www.sentryvo.com</div>`), 2);
  await b.close();
})();
