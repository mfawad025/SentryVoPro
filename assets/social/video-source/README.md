# SentryVo demo videos (with original music)

| File | Size | For |
|---|---|---|
| `../sentryvo-demo-vertical-1080x1920.mp4` | 9:16 | Reels, TikTok, Shorts, stories, X/LinkedIn mobile |
| `../sentryvo-demo-landscape-1920x1080.mp4` | 16:9 | YouTube, LinkedIn, X, website |
| `../sentryvo-demo-music.m4a` | audio only | the soundtrack on its own |
| `../sentryvo-demo2-vertical-1080x1920.mp4` | 9:16, 26 s | Video 2, "The last 72 hours of a leak" |
| `../sentryvo-demo2-landscape-1920x1080.mp4` | 16:9, 26 s | Video 2, landscape |
| `../sentryvo-demo2-music.m4a` | audio only | Video 2 soundtrack |
| `../sentryvo-demo3-vertical-1080x1920.mp4` | 9:16, 57 s | Video 3, "How to get protected" (buying a plan) |
| `../sentryvo-demo3-landscape-1920x1080.mp4` | 16:9, 55 s | Video 3, landscape |
| `../sentryvo-demo3-music-vertical.m4a`, `-landscape.m4a` | audio only | Video 3 soundtracks (one per version, the timings differ) |
| `../sentryvo-demo4-vertical-1080x1920.mp4`, `-landscape-1920x1080.mp4` | 30 s | Video 4, brand film "Your content. Only where you put it." |
| `../sentryvo-demo5-vertical-1080x1920.mp4`, `-landscape-1920x1080.mp4` | 32 s | Video 5, product tour "Inside SentryVo" |
| `../sentryvo-demo4-music.m4a`, `../sentryvo-demo5-music.m4a` | audio only | Video 4 and 5 soundtracks |
| `../sentryvo-demo6-vertical-1080x1920.mp4`, `-landscape-1920x1080.mp4` | 36 s | Video 6, illustrated presenter in a three-piece suit explaining SentryVo, with voiceover and captions |
| `../sentryvo-demo6-voiceover-audio.m4a` | audio only | Video 6 final sound (voice over the music); `../sentryvo-demo6-music.m4a` is the music alone |

Video 1 (31 s, "Leaked today. Gone tomorrow."): `promo.html`, `promo-landscape.html`, `make_music.py`.
Video 2 (26 s, the 72-hour case): `promo2.html` (open with `#land` for landscape), `make_music2.py`.
Record video 2 with `node record.js "$PWD/promo2.html" frames frames 30 1080x1920` and
`node record.js "$PWD/promo2.html#land" lframes frames 30 1920x1080`.

Videos 4 and 5: `promo4.html` and `promo5.html` (open with `#land` for
landscape, like video 2), music `make_music4.py` / `make_music5.py`, which
share the instruments in `synth.py`. Record with
`node record.js "$PWD/promo4.html" frames frames 30 1080x1920` and
`node record.js "$PWD/promo4.html#land" lframes frames 30 1920x1080`.
All names, links and numbers in them are made-up examples.

Video 6: `promo6.html` (same `#land` switch) and `make_music6.py`. The
presenter is an SVG drawn by the page's script and posed every frame from
the timeline (blinks, arm gestures). Voiceover: `make_voice6.py` speaks the
lines with the open-source Kokoro TTS model (Apache-2.0, voice "am_michael",
free for commercial use) and writes `promo6-voice.js`, which stretches the
page's timeline to the voice and moves his mouth with its loudness. Pass the
`voice6.json` it writes to `make_music6.py` so the music's hits follow too,
then mix the voice over the music with ffmpeg's sidechaincompress (music
ducks under the voice).

Video 3 (the purchase walkthrough) is a recording of the real site pages, not
an animation: `record-purchase.js` serves this repo at www.sentryvo.com inside
Playwright, answers every backend call with made-up example data (customer
"Luna Demo", luna.demo@example.com, `.example` leak links), and shows
`checkout-demo.html` in place of the hosted checkout. Nothing real is created.
It also writes `events.json` (clicks, typing, page changes, steps), which
`make_music3.py` uses to place the sound effects:

```bash
node record-purchase.js "$PWD/land" landscape     # or: "$PWD/vert" vertical
python3 make_music3.py land/events.json land-music.wav
ffmpeg -i land-music.wav -af loudnorm=I=-14:TP=-1.5:LRA=11 -c:a aac -b:a 192k land-music.m4a
ffmpeg -framerate 30 -i land/f%05d.jpg -i land-music.m4a -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy -shortest -movflags +faststart ../sentryvo-demo3-landscape-1920x1080.mp4
```

Re-record it after changing the sign-up form, checkout flow or dashboard so the
video keeps matching the site.

`promo.html` (vertical) and `promo-landscape.html` share one timeline, so the
same soundtrack fits both. `record.js` steps through the page frame by frame.

The music is original: `make_music.py` synthesises it from scratch with numpy
(no samples or third-party loops), so SentryVo owns it and there is no
copyright claim on it. Hits are timed to the video (radar pings, typing, a hit
on every "REMOVED" stamp, the final logo).

Rebuild after editing:

```bash
python3 make_music.py music.wav
mkdir -p frames lframes
node record.js "$PWD/promo.html" "$PWD/frames" frames 30 1080x1920
node record.js "$PWD/promo-landscape.html" "$PWD/lframes" frames 30 1920x1080
ffmpeg -i music.wav -af loudnorm=I=-14:TP=-1.5:LRA=11 -c:a aac -b:a 192k music.m4a
ffmpeg -framerate 30 -i frames/f%05d.jpg -i music.m4a -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy -shortest -movflags +faststart ../sentryvo-demo-vertical-1080x1920.mp4
ffmpeg -framerate 30 -i lframes/f%05d.jpg -i music.m4a -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -crf 18 -c:a copy -shortest -movflags +faststart ../sentryvo-demo-landscape-1920x1080.mp4
```

Needs Node with Playwright (Chromium), Python 3 with numpy, and ffmpeg.

## 2026 videos (corporate + glass design)

Shared look: `brand2026.css` and `brand2026.js` (`#land` switch, logo, `renderAt`). Since Dec 23 2026 they
match the website's corporate + glass design: navy with drifting blue/teal glows, frosted glass cards, IBM Plex type.
Videos 7 and 9 keep their timelines, so their music did not change.
The finished MP4s are not kept in the repo; rebuild them with these files.

- Video 7, brand film (30 s): `promo7.html`, music `make_music7.py`.
  `node record.js "$PWD/promo7.html" frames frames 30 1080x1920` (and `#land` at 1920x1080), then ffmpeg with the music.
- Video 8, account creation walkthrough (56 s): `record-signup.js`. It drives the real pages against a
  local copy of the server on a test database (API, WEBHOOK_SECRET and DB env vars), so the account is
  really created, paid for with a signed test webhook, and logged into. Music: `make_music3.py <events.json>`.
- Video 9, how SentryVo works (42 s): `promo9.html`, music `make_music9.py`.

LinkedIn profile picture and cover: `../render-linkedin-glass.js <outdir>` (the older flat navy set: `../render-linkedin-2026.js`).
All names, links and numbers in these videos are made-up examples.
