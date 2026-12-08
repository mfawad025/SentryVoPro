# SentryVo — how the system works right now

Keep this file current whenever scanner, reporting or email behaviour changes.
(Last updated: 2026-12-08)

## Scan schedule (server/cron.js + scanner.js)
- Hourly check (`SCAN_CHECK_CRON`, default `7 * * * *`). A client is scanned when their interval has passed since `users.last_scan_at`: Multiple and agency plans every `SCAN_INTERVAL_HOURS_MULTI` (6) hours, Single every `SCAN_INTERVAL_HOURS_SINGLE` (24). 20-minute grace. Runs never overlap.
- `/api/scan/run-now` and `npm run scan-now` scan everyone regardless of schedule.
- `/api/admin/schedule-status?key=ADMIN_KEY` shows the last hourly check, whether a scan run is in progress, and each active client's last/next scan and report.
- Every hourly check logs `Scan check: X of Y active client(s) due.` A run going longer than 3 hours is treated as stuck and no longer blocks new checks; Serper requests time out after 30 s.
- `/api/cron/tick?key=ADMIN_KEY` runs the same check as the hourly cron (due clients only, plus the daily admin digest). On a host that sleeps when idle (Render free plan), have cron-job.org call it every hour; otherwise nothing runs automatically.
- Admin digest: once a day, after the first check at or after `ADMIN_DIGEST_HOUR` (8, server time).
- Report emails are unchanged (plan cadence via `report_frequency_days`).

## Reverse image search (Google Lens)
- Once a day per client (`users.last_lens_at`), up to `LENS_IMAGES_PER_DAY` (4) of their photos go to Serper `/lens`, rotating through the list daily.
- Photos: `reference_images` table (admin: `GET /api/admin/reference-images?userId=`, `POST .../add?userId=` body `{urls:[...]}`, `GET .../clear?userId=`, all with the admin key) plus the preview images of the client's first 3 original links.
- A result is kept only if it names an alias in URL/title, or its picture matches the searched photo or a stored fingerprint. Lens matches are stricter than other searches: distance <= 3 bits (`LENS_MAX_DISTANCE`), compared on the full-size picture when Lens gives one, and pictures under 150 px are ignored (Lens also returns merely similar-looking pictures). Saved with `source = 'serper_lens'`, shown as "Reverse image", included in the admin digest. Not facial recognition.

## Scanning (server/scanner.js)
- Serper.dev Google search, `num: 100` (paid credits). Text queries per alias, plus Telegram (`t.me`) and a rotating slice of known leak sites. Google Images queries use the same leak terms as web (`"alias" leaked`, `"alias" nude`).
- **Relevance rules**
  - Web results: alias must be in the page URL or title (NOT Google's snippet). Matching ignores spaces, dashes, underscores, case; each field checked separately.
  - Google Images results: if the client has fingerprints, only a photo match counts (distance <= 5 of 64 bits, `FINGERPRINT_MAX_DISTANCE`); otherwise alias in URL/title.
  - Rescue pass: non-matching pages are opened and their preview images fingerprinted.
  - Search-result/tag pages (`/search/`, `?s=`, ...) are NOT reported: the page is opened and only items whose link/title names the client are saved (`source = search_expand`). `/join/`-style links are skipped.
  - Page-crawl expansion on known sites only claims media whose own URL names the client.
  - **Big-platform profile pages** (x.com/name, instagram.com/name, tiktok.com/@name, reddit.com/user/name, youtube.com/@name, facebook.com/name, ...; `profileHandle` in constants.js) are kept only if the account's username contains one of the client's names (fake/impersonation account) or a photo matched. A profile titled with a post that merely mentions the client is not a leak. Individual posts (`/status/`, `/p/`, `/comments/`, ...) follow the normal rules. Saved `found`/`manual_review` links that fail today's rules are dismissed on the next scan.
- **Own content is never reported:** a result is skipped if its host equals, or is any subdomain of, the host of one of the client's original links (e.g. original `onlyfans.com/x` also covers `cdn.onlyfans.com`). One-way only. Already-saved `found`/`manual_review` leaks that match are set to `dismissed` on the next scan. **Company families** (constants.js `OWN_DOMAIN_FAMILIES`): an original link on any domain of a family covers the whole family — pornhub.com/.org/.net, phncdn.com, modelhub.com; chaturbate.com + highwebmedia.com. Extra families via Render env `OWN_DOMAIN_FAMILIES_EXTRA` (JSON array of arrays). Other cross-domain CDNs (e.g. twimg.com for x.com) are NOT covered — add such links as original links.
- Fingerprints: dHash only, no images stored (`content_fingerprints`, max 300/client). Upload page: `admin-fingerprints.html`.
- Statuses: found -> reported / manual_review (major platforms) -> removed; `dismissed` = excluded everywhere.
- **Big-platform links need the admin's approval** before the client sees them: `manual_review` with `leaks.approved_at` NULL is hidden from the client's report, dashboard and counts (`CLIENT_VISIBLE` in db.js). Approving from the digest sets `approved_at`; the link then appears in the client's next report. Links that existed when this was added were marked approved.

## Takedowns
- Known sites: one consolidated email per domain. Unknown: per-link flow. Major platforms never emailed; flagged `manual_review` with the platform's own form/policy link. The list is `MAJOR_PLATFORM_REPORT_LINKS` (+ `MAJOR_PLATFORMS_NO_FORM`, which show "No known form") in constants.js: YouTube, TikTok, Facebook, Instagram, X, Reddit, Pinterest, Tumblr, LinkedIn, Snapchat, Threads, **Bluesky (bsky.app/.social/.network), Discord, Twitch, Vimeo, Telegram (t.me, telegram.me, telegram.org, telegra.ph; report by email dmca@telegram.org, public content only)**, and with no form: Dailymotion, Flickr, Imgur, Medium, Quora, WhatsApp, VK, OK.ru, Weibo, Mastodon.social, Substack, Patreon, OnlyFans, Fansly. The hosting-org/abuse-email safety net in scanner.js covers the same names. To add a platform, add its domain there. The free/prospect scan keeps Telegram results (exception in `scanProspect`); other big platforms are skipped there.

## Reports
- Client report email on plan cadence: multi = daily, single = every 3 days, **admin-added (source `fiverr`) clients = daily** with a BCC copy to `ADMIN_DIGEST_EMAIL` (or `SMTP_USER`).
- **Fixed send time:** a report is due on its calendar day (`report_frequency_days` after the last one) from `REPORT_HOUR` (default 9) in `REPORT_TIMEZONE` (default Asia/Karachi), so it arrives at the same time every day; a report a day or more late goes out at the next hourly check. A client whose report is due is scanned first if their last scan is over 2 hours old. Reports are also sent for clients that didn't need a scan in that check. (The old rule, "24 h minus 2 h after the last report, at the next scan", made the time drift.)
- `sendDailyReportEmail` throws if SMTP is not configured (no silent "success").

## Admin digest (daily) — manual reporting
- Sent **every day**, also when there are no new links, at the first hourly check from `ADMIN_DIGEST_HOUR` (default = `REPORT_HOUR`) in `REPORT_TIMEZONE`, after that check's scans and reports. The day it was sent is stored in `app_state` (`admin_digest_day`), so restarts neither repeat nor skip it. A missing daily email therefore always means something is wrong.
- Top: **Your clients** table (last scan, last report, links found in 24 h) with warnings: scan overdue, report due but not sent, searches failed in the last scan (Serper credits).
- Then the links, per client, in three lists, each link with its button beside it:
  1. **Web links** (Google Search pages: `serper_web`, `search_expand`) → "Report to Google" (Google DMCA form).
  2. **Google Images links** (`serper_image`, `serper_lens`) → "Report to Google"; shows the page and the image file.
  3. **Big platforms** (`manual_review`) → "Report on <platform>" (that platform's copyright form).
- Under each link: **Why** it was flagged (name in address / name in page title + the title / photo match / reverse image / site search page) and a **Not a leak** button; big-platform links also get **Approve**. The buttons open `/api/leak-action` (signed per leak and action with `ADMIN_SECRET_KEY`, no admin key in the email), which shows a confirm page; the change happens only on its POST button, so mail scanners opening links can't trigger it. Not a leak = `dismissed`.
- Attached `.txt` has the Google links grouped into web and image sections. Each leak is sent once (`admin_digest_sent_at`), except big-platform links waiting for approval, which are repeated daily until approved or dismissed. Google TCRP was REJECTED, so submissions to Google are manual.
- Join / sign-up / redirect pages (`/join`, `/signup`, `/go`, `/out`, ...) are never saved or reported: they hold no copyrighted content, so a DMCA notice for them would be invalid.

## Admin endpoints (all need `?key=ADMIN_SECRET_KEY`)
- `/api/admin/send-report?email=&scan=1` — send a client's full report now.
- `/api/admin/send-digest-now[?all=yes]` — send the admin digest now (`all=yes` = re-send everything not yet marked submitted to Google).
- `/api/admin/leak-debug?email=[&dismiss=ids]` — inspect / dismiss leaks.
- `/api/admin/google-delist?userId=` and `POST .../mark` — per-client Google list; `admin-google-delist.html`.
- `/api/scan/run-now` and `/api/test-email` also need the admin key now (either `?key=` or an `X-Admin-Key` header).

## Free scan (homepage)
- Uses the same searches and filtering as the admin's prospect scan (`scanner.scanProspect`): "name" leaked / nude, Telegram and today's two leak-site groups (about 5 Serper queries, run in parallel), keeping only pages whose address or title names them, and skipping big platforms, creator sites, search, join and **site front pages** (`isHomePageUrl`: path `/` with no query; a front page holds no specific leak). Each result shows the page title as the link plus the exact page address beneath it (`shortPageAddress` in `script.js`, e.g. `fapello.com/kitsykat`). Client scans and reports are unchanged by this (front-page filtering applies only to the free/prospect scan). So the count matches what an outreach email says (the email can count a few more when the prospect has several spellings; the leak-site groups rotate daily). Top 3 shown with a "+N more" teaser. Each free scan now costs ~5 queries instead of 1, so the most `FREE_SCAN_DAILY_SITE_CAP` (25) can use is ~125 queries a day.
- One free scan per visitor, ever: `free_scans` table keyed by a salted SHA-256 of the IP (`FREE_SCAN_SALT`), plus a 1-year `sv_free_scan_used` cookie. Failed searches give the scan back. Site-wide daily cap `FREE_SCAN_DAILY_SITE_CAP` still applies.
- Known limits: visitors sharing one IP (office, some mobile carriers) share one free scan; a VPN plus cleared cookies gets another.

## Security
- Login/reset: 10 attempts per 15 min per IP. Register/forgot-password: 10 per hour per IP. Passwords min 6 characters everywhere.
- Dashboards, agency dashboard, free-scan results and report emails escape all scraped text and only link `http(s)` URLs.

## Billing (Lemon Squeezy webhook)
- Every `subscription_*` event updates the account from the subscription's status: active / on_trial / past_due / cancelled keep `users.status = 'active'` (cancelled keeps scanning until `subscription_ends_at`); paused -> 'paused'; expired / unpaid -> 'expired'. Only 'active' accounts are scanned.
- Account found by `custom_data.user_id` (checkout_ref) or by `ls_subscription_id`. Agency owner changes are applied to their creators too.
- Invoice events (`subscription_payment_*`) are logged only; Lemon Squeezy follows up with `subscription_updated`.
- Subscribe the webhook to: order_created, subscription_created, subscription_updated, subscription_cancelled, subscription_resumed, subscription_expired, subscription_paused, subscription_unpaused.

## Not built yet
Follow-up/escalation notices, impersonator (fake account) search, managed top plan.

## Design (2026-10 redesign)
- Shared tokens, fonts (Unbounded / Instrument Sans / Martian Mono), buttons and the Radar Sweep logo live in `style.css`; light by default, dark via `prefers-color-scheme`.
- Homepage-only sections and animations: `home.css` + `home.js` (classes prefixed `h-`). The real free scan still runs through `script.js` (`#free-scan-*` ids).
- Logo files: `assets/favicon.svg`, `assets/logo-mark.svg`, `assets/logo-icon.png` (512px app icon), `assets/logo-full.png` (1200×630 share image). `logo-nav.png` and `logo-full-trimmed.png` are no longer used.

## Sales partner referrals (Lemon Squeezy affiliates)
- Store `mfawad442`. Every public page loads Lemon Squeezy's `affiliate.js`. Partner links look like `https://www.sentryvo.com/?aff=CODE`.
- `script.js` also keeps the code in localStorage for 60 days (`sv_referral`), so it survives ad blockers, and prefills the optional "Referral code" box on both sign-up forms.
- The server adds `aff=CODE` to the Lemon Squeezy checkout URL (`lemonsqueezy.js`) and saves it in `users.referral_code`. Lemon Squeezy calculates and pays the commission.
- Keep `REFERRAL_DAYS` in `script.js` equal to the cookie length set in Lemon Squeezy.
- **Partners without a Lemon Squeezy account (paid by hand):** pick any code (letters, numbers, `-`, `_`) and give them `https://www.sentryvo.com/?aff=CODE`. Nothing to set up; sign-ups through it get the code in `users.referral_code` (Lemon Squeezy ignores codes it doesn't know). `GET /api/admin/referrals?key=ADMIN_KEY[&code=CODE][&rate=20][&format=json]` (rate defaults to 20%, or env `PARTNER_COMMISSION_RATE`) lists per code every account that signed up with it, whether it is paying now (`status = active`), months since sign-up, and this month's commission (default 20%) on paying clients at their regular monthly price (Single $50, Multiple $100, Agency Starter $200, Growth $500). Codes are grouped case-insensitively. A visitor who also clicked a Lemon Squeezy affiliate's link gets that affiliate's code instead (it takes priority in `getReferralCode`).

## Prospect outreach (admin only) — server/outreach.js, prospectContact.js, admin-prospects.html
- **Purpose:** find creators who are NOT clients, scan public search results for leaks of their name, and email them only at a business address they published themselves, only after the admin approves each email. Prospects never get takedowns, Google requests or site reports.
- **Page:** `admin-prospects.html` (admin key, sent as `X-Admin-Key`). Add leads one at a time, as pasted link-in-bio URLs (handle taken from the URL), or as a CSV (`handle,aliases,source_url,region,notes`).
- **Statuses:** new → scanned → contact_found / dm_manually → approved (queued) → sent → replied / opted_out / signed_up; or skipped.
- **Scan** (`scanner.scanProspect`): text search only, same strict alias matching, max 3 aliases; skips big platforms, creator/link-in-bio sites, the creator's own links, search and join pages. Results go to `prospect_results` only. Daily cap `PROSPECT_SCANS_PER_DAY` (20; ~6 Serper queries per alias).
- **Contact finder** (`prospectContact.findContact`): reads the link-in-bio page (and up to two of their own sites: home + /contact) through `safeFetch`. Keeps an email only when its own label says business/booking/contact/collab/management/press… (mailto link text, Linktree title, or the words right before it). No guessing, no login-only platforms, no bought lists. None found → `dm_manually` (the page gives a DM text to copy).
- **Approval rules** (`approvalProblems`): sender settings filled in, published business email, not opted out, region `us` or `other` (EU/UK/Canada = DM only), at least `OUTREACH_MIN_MATCHES` (3) matches, draft built. An email typed by the admin needs the URL of the page where the creator published it.
- **Sending:** at most `OUTREACH_DAILY_LIMIT` (10) emails per rolling 24 h; approved emails beyond that wait in the queue and go out on the hourly check. One follow-up after `OUTREACH_FOLLOWUP_DAYS` (4) if no reply/opt-out; nothing after that. "Mark replied" stops the follow-up.
- **Every email** gets a fixed footer the admin can't edit: where the address was found, opt-out link, privacy policy, `OUTREACH_POSTAL_ADDRESS` (CAN-SPAM), plus `List-Unsubscribe` / one-click `List-Unsubscribe-Post` headers. Opt-out link: `/api/outreach/opt-out?e=…&t=…` (HMAC with ADMIN_SECRET_KEY) shows a confirm page; POST (or mail-client one-click) adds the address to `email_blocklist` forever and marks matching prospects `opted_out`.
- **Email links:** `https://www.sentryvo.com/?scan=NAME&ref=prospect-ID#free-scan-input` fills in the free scan; `script.js` keeps the ref for 60 days and sends it as `prospectRef` with sign-up, which marks the prospect `signed_up`.
- **Retention:** prospects that never signed up are deleted after `PROSPECT_RETENTION_DAYS` (90), with their results and email text; the blocklist stays.
- **Daily summary email** shows an Outreach line (sent, replies, sign-ups, opt-outs, drafts to review).
- **Settings:** `OUTREACH_FROM_NAME`, `OUTREACH_FROM_EMAIL`, `OUTREACH_POSTAL_ADDRESS` (required to send), optional `OUTREACH_REPLY_TO`, `OUTREACH_SMTP_HOST/PORT/USER/PASS` (separate sending account; defaults to the SMTP_* one). Use a separate sending domain/subdomain with SPF, DKIM and DMARC so cold email can't hurt client report delivery.

- **Scan failure warning (admin daily email):** shows how many text/image searches failed and how many photo (Lens) searches failed, plus the real error text (first 3 distinct, from `lastScanStats.reasons`). A photo search fails when Serper cannot open the client's image URL; that is not a credits problem. The stats are kept in memory, so they reset when Render restarts.
- **Edit a client's original links:** `admin-edit-aliases.html` now also shows the client's original links (one per line) and saves them with `POST /api/admin/replace-original-links?key=ADMIN_KEY` (replaces the whole list; links must start with http/https). `find-user` returns `originalLinks`. Own-content protection uses the new list from the next scan.
- **Removal check (stricter):** a link becomes `removed` only if the page answers HTTP 404/410 on two tries 5 seconds apart, or its domain no longer exists (DNS). 403s, timeouts, redirects and connection errors no longer count (they showed live pages as Removed). `GET /api/admin/restore-removed?userId=ID&key=ADMIN_KEY` sets a client's `removed` links back to `reported` so they are re-tested.

## Blog (SEO)
- Posts are static pages `blog-*.html` (same head/header/footer as `blog-dmca-guide.html`), each listed as a card in `blog.html` and in `sitemap.xml`. Added 2026-11: `blog-remove-from-google.html`, `blog-telegram-leaks.html` (Telegram's own FAQ says copyright requests go to dmca@telegram.org and cover public content only, not private chats), `blog-find-your-leaked-content.html`, `blog-what-dmca-can-remove.html`, `blog-dmca-counter-notice.html`. A new post needs: its file, a card in `blog.html`, a `<url>` in `sitemap.xml`, then "Request indexing" in Search Console.
- **Re-report to chosen sites:** `GET /api/admin/rereport?domains=a.com,b.com[&userId=ID]&key=ADMIN_KEY` sets that client's (or all clients') `reported`/`removed` links on those sites (and subdomains) back to `found`; the next scan (or `/api/scan/run-now?key=...`) then sends fresh consolidated notices to the site's email on the list. Update the list first with `site-emails/add`.
- **Lemon Squeezy test mode:** webhook events with `meta.test_mode = true` are ignored (200 reply, nothing changes), so a test payment can never activate an account. Set env `LEMONSQUEEZY_ALLOW_TEST_MODE=true` only while deliberately testing.
- **Website DMCA emails page:** `https://www.sentryvo.com/admin-site-emails.html` lists every website with its email (sorted, searchable), with Save, Delete, Add and a per-site Re-report button. It saves with `POST /api/admin/site-emails/save` (body JSON, so `+` is kept). Emails are validated (`db.cleanSiteEmail`): one address, no spaces. Why this exists: in a web address a `+` means a space, so `.../site-emails/add?email=name+dmca@gmail.com` stored "name dmca@gmail.com". Now spaces in an email are turned back into `+` (on save, on read, and by a one-time repair at startup). When using the `/add` link by hand, write the plus as `%2B`.
- **Weekly repeat (reports and Google):** during each scan, before notices are sent, links that were reported 7 or more days ago (`REREPORT_AFTER_DAYS`, default 7) are re-checked. If clearly gone (404/410/dead domain) they become `removed`; otherwise they go back to `found` and the normal takedown step sends a new notice (one consolidated email per known site) marked "Reminder: ... follow-up to our earlier notice(s)". Each link gets at most `REREPORT_MAX` notices (default 8, counted in `leaks.report_count`; `markLeakStatus(...,'reported')` adds 1). Google: links put in the admin digest 7+ days ago that are still online get `admin_digest_sent_at` and `google_submitted_at` cleared, so they appear in the next digest and Google delisting list again. Google submission itself stays manual. Code: `requeueStaleReports`, `requeueStaleGoogleLinks` (scanner.js), `getStaleReportedLeaks`, `requeueLeak`, `getStaleDigestLeaks`, `requeueForDigest` (db.js). Tested on a local Postgres.


## 2026-11-24 — Store-review edits (public pages)
- terms.html / privacy.html: removed "working draft" banners and bracketed lawyer notes; real date; operator line (Muhammad Fawad, Pakistan); limitation-of-liability text written; privacy deletion process (30 days) written.
- Adult-platform wording removed from public pages (index, pricing): neutral wording ("subscription platforms", "pirate and file-sharing sites"). register.html platform lists and the blog were left unchanged on purpose.
- Hero changed from "Leaked today. Gone tomorrow." to "Find leaks daily. Takedowns, filed for you."; FAQ now says "typically within 24 hours ... cannot guarantee removal".
- New refund.html (14-day refund on first payment); pricing FAQ + JSON-LD + terms section 6 updated; "Refund Policy" link added in footers; sitemap.xml updated.

## 2026-12-08 — Creator protection, Phase 1 (SPEC_CREATOR_PROTECTION.md)
- **1. Customer type at signup.** `users.customer_type` = `course_ebook` | `photo_art` | `other_digital` (labels and example names in `constants.js` `CUSTOMER_TYPES`, mirrored in `script.js` `window.SENTRYVO_CUSTOMER_TYPES`). NULL = account created before this (the existing clients); they keep the original name-based scanning. `users.content_attested_at` = when the customer ticked "my content is not adult content".
  - Required on `/api/register` (`customerType`, `notAdult: true`), `/api/agency/add-creator` (both) and `/api/admin/add-client` (`customerType`); `/api/register/agency` requires `notAdult: true`. Without them the request is refused with a clear message.
  - register.html: "What do you want to protect?" (3 choices), "Where do you sell or publish?" (Gumroad, Teachable, Kajabi, Udemy, Payhip, Etsy, Patreon, YouTube, Own website, Other) replacing the old OnlyFans/Fansly/... lists, "Name or brand", "Names and product titles to monitor" (placeholder follows the chosen type), and the not-adult confirmation. The selling platforms are optional, stored in `users.platforms` (`cleanSellingPlatforms`, max 12), reference only. The old "Single covers exactly one platform" rule is gone. The plan choice (Single/Multiple) is unchanged until plan limits are built.
  - admin-add-client.html and agency-dashboard.html (Add a Creator) got the "What they protect" field and the new wording; the agency form also has the not-adult confirmation; register-agency.html has it too. Dashboard Brand Profile shows "What You Protect" and "Names and Product Titles Monitored"; `/api/dashboard/summary` returns `customerType` and `customerTypeLabel`. The database column is still `aliases`.
  - style.css: checkbox/radio chips inside `.field` (`.field label.chip`) are now laid out in one line.
- **2. Product-based scanning.** Customers with a `customer_type` are searched by each name / product title / username with their type's terms (`CUSTOMER_TYPES[type].searchTerms` in constants.js): courses/ebooks "free download", "pdf", "telegram", "torrent"; photography/art "free download", "telegram", "torrent", "wallpaper"; other digital "free download", "telegram", "torrent", "crack". Google Images uses `imageTerms`. 4 web queries per title per scan; no platform queries and no rotating leak-site groups for these customers (that list is the old adult leak sites). Verification is unchanged: the title in the page address or title (`matchesAlias`), or a photo fingerprint match; own content, big-platform manual review, search/join pages and profile rules all still apply. Accounts without a type keep `buildTextQueries` ("leaked", "nude", platforms, t.me, leak-site groups). Code: `buildProductQueries`, `queriesForUser`, `imageQueriesForUser` (scanner.js). Tested on a local Postgres: a course customer got the 4 product queries, a leak page was saved, their own page and an unrelated page were skipped, a Telegram post went to manual review; a no-type client got exactly the old queries.
  - Watch: a very generic product title (one common word) will match unrelated pages. Prefer full titles and brand names.

