// Renders assets/og-image.png (1200x630), the share image for Open Graph / X cards.
// Run: node assets/social/render-og-image.js
const { chromium } = require('playwright');
const path = require('path');
const mark = `<svg viewBox="0 0 64 64" width="100%" height="100%"><circle cx="32" cy="32" r="26" fill="none" stroke="#EAF0FA" stroke-width="4.5"/><circle cx="32" cy="32" r="14.5" fill="none" stroke="#EAF0FA" stroke-width="4" opacity=".35"/><path d="M32 32 L32 6 A26 26 0 0 1 54.5 19 Z" fill="#7FA3FF"/><circle cx="46" cy="42" r="3.2" fill="#EAF0FA"/><circle cx="32" cy="32" r="5" fill="#7FA3FF"/></svg>`;
const row = (u, s, c) => `<div style="display:flex;justify-content:space-between;gap:16px;padding:13px 0;border-top:1px solid rgba(255,255,255,.1);font:500 19px/1.2 'IBM Plex Mono';color:#DCE5F5"><span>${u}</span><span style="font:600 15px/1.2 'IBM Plex Sans';letter-spacing:.08em;color:${c}">${s}</span></div>`;
const chip = (t, c) => `<span style="display:inline-flex;align-items:center;gap:9px;font:500 19px/1 'IBM Plex Sans';color:#EAF0FA;border:1px solid rgba(255,255,255,.18);background:linear-gradient(160deg,rgba(255,255,255,.13),rgba(255,255,255,.04));border-radius:999px;padding:10px 16px"><i style="width:9px;height:9px;border-radius:50%;background:${c}"></i>${t}</span>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500&display=swap" rel="stylesheet">
<style>*{margin:0;box-sizing:border-box}body{width:1200px;height:630px;overflow:hidden;background:#0A1630;position:relative;font-family:'IBM Plex Sans';color:#EAF0FA}
.b{position:absolute;border-radius:50%;filter:blur(90px)}
.g{position:absolute;inset:0;background-image:linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px);background-size:40px 40px;-webkit-mask-image:radial-gradient(90% 90% at 40% 40%,#000 30%,transparent 85%)}
.grad{background:linear-gradient(90deg,#9DB8FF,#5FE3C0);-webkit-background-clip:text;background-clip:text;color:transparent}</style></head><body>
<div class="b" style="width:620px;height:460px;left:-160px;top:-200px;background:#1D4ED8;opacity:.7"></div>
<div class="b" style="width:520px;height:420px;right:-120px;bottom:-200px;background:#0E9F8A;opacity:.5"></div>
<div class="g"></div>
<div style="position:absolute;left:70px;top:62px;display:flex;align-items:center;gap:14px;font:600 34px/1 'IBM Plex Sans';letter-spacing:-.02em"><div style="width:50px;height:50px">${mark}</div>SentryVo</div>
<div style="position:absolute;left:70px;top:168px;width:620px">
  <div style="font:600 17px/1 'IBM Plex Sans';letter-spacing:.2em;text-transform:uppercase;color:#7FA3FF">Brand &amp; content protection</div>
  <div style="margin-top:18px;font:700 52px/1.1 'IBM Plex Sans';letter-spacing:-.025em">Protect your products and brand from <span class="grad">copies, fakes and counterfeits.</span></div>
  <div style="margin-top:30px;display:flex;flex-wrap:wrap;gap:10px;width:600px">${chip('DMCA takedowns', '#7FA3FF')}${chip('Google removal', '#5FE3C0')}${chip('Fake accounts', '#F7C47A')}${chip('Counterfeits', '#F7C47A')}</div>
</div>
<div style="position:absolute;right:66px;top:170px;width:400px;border-radius:20px;padding:22px 24px 10px;border:1px solid rgba(255,255,255,.18);background:linear-gradient(160deg,rgba(255,255,255,.14),rgba(255,255,255,.04));box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 30px 60px -30px rgba(0,0,0,.7)">
  <div style="display:flex;justify-content:space-between;align-items:center;font:600 19px/1 'IBM Plex Sans';margin-bottom:14px"><span>Scanning every 6 hours</span><span style="color:#5FE3C0;display:flex;align-items:center;gap:7px"><i style="width:9px;height:9px;border-radius:50%;background:#10B981"></i>Active</span></div>
  ${row('copy.example/serum', 'REMOVED', '#5FE3C0')}${row('t.me/s/dupes', 'NOTICE SENT', '#F7C47A')}${row('shop.example/item', 'FOUND', '#AFC4FF')}
</div>
<div style="position:absolute;right:66px;bottom:52px;font:500 20px/1 'IBM Plex Mono';letter-spacing:.08em;color:#9FB0CC">www.sentryvo.com</div>
</body></html>`;
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1200, height: 630 } });
  await p.setContent(html, { waitUntil: 'networkidle' });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: path.join(__dirname, '..', 'og-image.png') });
  await b.close();
})();
