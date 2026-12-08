# SentryVo Creator Protection: Functionality and Packages Spec

2026-12-08 · Muhammad Fawad

This spec tells Claude Code how to turn SentryVo from an adult-creator service into general content protection for course creators, ebook sellers, photographers and artists, keeping the existing engine and changing positioning, onboarding, wording and packages.

## Positioning

SentryVo finds unauthorised copies of a creator's digital work and files takedown notices, then shows the creator honestly what happened to each link. It stops serving adult-content creators. It does not promise removal, because each host decides whether to act.

**Target customers, in order**

1. Course and ebook creators: video courses, PDFs, templates, presets, software and other digital products that are re-shared on Telegram, file-sharing sites and search results.
2. Photographers, illustrators and digital artists: images that are re-uploaded, resold or used on other sites without permission.
3. Later, small ecommerce brands (Shopify first), as a separate product. See Phase 3 below.

**What makes it different from competitors**

- It sends real notices to the site, host, CDN and registrar, instead of giving the customer templates to send.
- It asks Google to remove links and repeats every 7 days while a link is still online.
- It shows separate counts for reported, Google removal requested, removed and still live, so a customer can see what is working.
- Photo fingerprints catch resized, flipped or watermarked copies without storing the original photo.

## Existing functionality to keep

These already work in the repo (mfawad025/SentryVoPro, Node/Express backend on Render, static frontend on GitHub Pages). Keep them working and reuse them for the new audience. Read SYSTEM_NOTES.md first.

| Area | What it does today |
| --- | --- |
| Scanning | Serper.dev Google web and image search, Google Lens reverse image search, Telegram, Reddit, X and a rotating sweep of known pirate and file-sharing sites. Scans run daily on Single and every 6 hours on Multiple. |
| Matching | Alias matching on the page address or title, perceptual photo fingerprints (dHash, distance 5, up to 300 photos per customer), search-page expansion, and own-content protection so the customer's own pages and image servers are never reported. |
| Front-page filter | Pages that are only a site's home page are skipped, so results point to the exact leak page. |
| Takedown notices | Sites on the admin site-email list get one consolidated notice per site listing all links. Unknown sites get per-link notices to a scraped, RDAP or guessed abuse address. Major platforms (Bluesky, Discord, Twitch, Telegram, Vimeo and others) are never emailed; they go to manual review with the platform's official report link. |
| Repeat reporting | Links still online after 7 days are re-reported, up to 8 notices per link, with a "Reminder" subject. Google removal links are queued again the same way. |
| Status checks | A strict recheck marks a link removed only on a 404 or 410 or a dead domain, never on a 403, redirect or timeout. Admin can restore wrongly removed links. |
| Statuses | found, reported, manual_review, removed, dismissed. |
| Reports and dashboard | Per-customer dashboard, Excel export of full history, daily or 3-day report emails, and a daily admin summary that shows scan failures with the real error text. |
| Free scan | Public scan on the homepage that shows the exact page of each result, with a short address under it. |
| Accounts | Admin can add a client, edit aliases and original links, resend a password link, and set accounts to cancelled. Customers have their own login. |
| Agencies | Agency owner accounts with a roster of creators, each with their own login, billed as one subscription per tier. |
| Admin tools | Site-emails page (view, edit, add, delete, re-report per site), Google delisting list, fingerprints page, prospects page. |
| Billing | Lemon Squeezy webhooks and the affiliate parameter ?aff=CODE. Lemon Squeezy has suspended the store, so billing must be moved (see Rules). |

## New functionality to build

Phase 1 is what must exist before the new positioning goes live. Phase 2 follows once there are paying customers.

| Feature | What to build | Phase |
| --- | --- | --- |
| Customer type at signup | Ask what the customer protects: course or ebook, photography or art, or other digital product. Store it on the user. Use it to pick example text and search templates. Keep the database column `aliases`, but show it as "Names and product titles". | 1 |
| Product-based scanning | Customer enters product titles, brand names and usernames. For each one, build search queries such as "<title> free download", "<title> pdf", "<title> telegram" and "<title> torrent". Verify a result by title match on the page address or title, or by a photo fingerprint match. | 1 |
| Ownership proof | At signup the customer gives links to their official product pages (sales page, course platform, portfolio). These are the own-content list and are never reported. Keep the existing rule: never ask for the leaked link. | 1 |
| Google removal tracking | Rename the status to "Google removal requested" with the request date. After 7 days, check with a Serper search whether the URL is still in Google results and show "Not in Google" or "Still in Google". Never claim a link is delisted unless the check shows it. | 1 |
| Escalation ladder | Per link, track the level reached: site, host, CDN, registrar. Detect Cloudflare and other CDNs and use their abuse forms or contacts. Keep the 7-day repeat and the maximum of 8 notices. | 1 |
| Honest dashboard | Show four counts: reported, Google removal requested, removed, still online. Per link show attempt count and last attempt date, and a label such as "Still online after 3 reports". Add a status filter. | 1 |
| Monthly results email | One email a month per customer: links found, reports sent, Google requests, removed, still online, and what happens next. Plain wording, no guarantees. | 1 |
| Plan limits | Enforce the limits in the Packages table: number of products, names, photos, scan frequency. Show usage in the dashboard and an upgrade prompt at the limit. | 1 |
| Free scan for products | The homepage scan accepts a product title or creator name, shows exact leak pages, and offers an email signup that creates a prospect in the admin prospects page. | 1 |
| Payment provider module | Put billing behind one interface so the provider can change. Target provider: Paddle. Keep the test-mode guard and the affiliate code stored in the SentryVo database, so referrals do not depend on one provider. | 1 |
| Ending service to adult clients | Admin action that marks an account "ending" with an end date. Scanning and reports continue until that date, then the account is set to cancelled. Include a data export. | 1 |
| Evidence screenshots | Save a screenshot and timestamp of each reported page and attach it to the customer's record and to notices where the recipient accepts attachments. | 2 |
| Per-buyer watermarking | For PDFs and course videos, add a hidden per-buyer mark so a leak can be traced to a buyer. | 2 |
| Payment processor and ad network reports | Report repeat infringer sites to the payment services and ad networks that fund them. | 2 |
| WooCommerce and Shopify import | Import product images and titles from a store as the reference set. | 2 |

## Packages

These replace the current Single ($30 first month, then $50) and Multiple ($60 first month, then $100) plans. Prices are proposed and in USD per month. They sit between CoursePiracy ($19 to $149) and DMCA Masters ($89 to $359). The limits are set so search costs stay below what each plan earns; check them against real Serper usage before launch.

| | Starter | Pro | Studio |
| --- | --- | --- | --- |
| Price per month | $19 | $39 | $99 |
| For | One creator starting out | One creator or brand with several products | Several brands, or a small agency |
| Brands or creators | 1 | 1 | Up to 5 |
| Products or titles | 3 | 10 | 50 |
| Names and usernames | 3 | 10 | 30 |
| Photo fingerprints | 50 | 300 | 1,000 |
| Scan frequency | Daily | Every 6 hours | Every 6 hours |
| Reverse image search | Weekly | Daily | Daily |
| Automated takedown notices | Yes | Yes | Yes |
| Google removal requests | Yes | Yes | Yes |
| 7-day repeat reporting | Yes | Yes | Yes |
| Escalation to CDN and registrar | No | Yes | Yes |
| Results email | Monthly | Weekly | Weekly, per brand |
| Dashboard and Excel export | Yes | Yes | Yes |
| Support | Email | Email, priority | Email, priority |

**Rules for all plans**

- 14-day refund on the first payment (refund.html is already live). No first-month discount.
- Cancel any time; protection runs to the end of the paid period.
- The existing agency tiers stay as they are (up to 5 creators, up to 15 creators, 15 or more by quote). Reword "creators" to "creators or brands" and remove adult-specific wording.
- Plans are stored in one config file with their limits, so prices and limits can change without code changes.

## Site and code changes

First search the whole repo (HTML, script.js, server/, email templates) for these words and review every hit: stage name, OnlyFans, Fansly, ManyVids, Chaturbate, PornHub, Fancentro, fans, subscription site, adult, NSFW, explicit, model. Then change the files below.

| File or area | Change |
| --- | --- |
| index.html | Headline and lede for course creators, ebook sellers, photographers and artists. Replace the rotating platform words with Gumroad, Teachable, Kajabi, Etsy, YouTube and your own site. Replace the demo feed, the 72-hour timeline and the example names (astro_domina and similar) with a course or ebook example. Replace the "faceless creator" FAQ with "What do you scan for?". Update the Single and Multiple pricing blocks to the three new plans. Keep the "illustrative example" labels. |
| pricing.html | New plan table, the three plans, FAQ and JSON-LD. Remove "Single Keyword/Account" and "Multiple Keywords/Accounts". |
| register.html and register-agency.html | Replace the platform dropdown and checkboxes with a customer-type choice and a list of selling platforms (Gumroad, Teachable, Kajabi, Udemy, Payhip, Etsy, Patreon, YouTube, own site, other). Change "Full name / stage name" to "Name or brand". Change the alias field to "Names and product titles to monitor". Replace examples that use onlyfans.com with yourname.com/course. |
| agency-dashboard.html and admin-add-client.html | Replace the placeholder platform list and the stage-name wording. Add the customer-type field. |
| about.html and agencies.html | Describe the service for creators of digital products. Keep the true history: started as a Fiverr gig, handling takedowns since 2020. |
| terms.html and privacy.html | Update "What SentryVo does" and the data section to say names and product titles instead of stage names, and remove any adult-content reference. Update the plan and refund wording. Keep the current date and operator line. |
| Blog | Review the existing posts. Keep general ones. Rewrite or remove wording that targets adult creators (check blog-what-dmca-can-remove.html and blog-remove-from-google.html). Add posts for course and ebook piracy and for photographers. |
| script.js (free scan) | Change the input placeholder, results text and the email signup wording. Keep the exact-page results and the front-page filter. |
| server/ email templates | Replace stage-name wording in customer reports, DMCA notices and the daily admin summary. The notice text must still say the sender has a good-faith belief and is the owner or authorised agent. |
| server/constants.js and plan config | Add the plan config (limits and scan frequency per plan) and the customer-type list. Do not remove the major-platform and site-email logic. |
| Meta and structured data | Update page titles, meta descriptions and JSON-LD on every page. Update sitemap.xml for new pages. |
| SYSTEM_NOTES.md | Record every change made, with the date, in the existing format. |

## Phase 3: ecommerce brands and Shopify

Build this only after Phase 1 has paying creator customers and at least five brands have said they would pay. Until then, publish only a waitlist on /brands and describe brand protection as stolen photo and fake store protection.

**One domain, one backend**

- Keep sentryvo.com. Add /creators and /brands landing pages. The homepage stays short and sends each visitor to one of them.
- One signup asks for the customer type (creator or brand). The type decides the plan list, the form fields and the scans that run.
- One database, one scanner and one dashboard. A customer can add a brand to a creator account later.
- Brand plans are separate from the creator plans, with limits on stores, products and marketplaces. Prices are to be set by the owner [placeholder: Starter $49, Growth $99, Studio $199].

**Brand protection features**

| Feature | What to build |
| --- | --- |
| Marketplace report preparation | For Amazon, Etsy, eBay and AliExpress, collect the listing URL, screenshot, matching photos and the owner's details, and fill the platform's report form text so the owner can submit it. Mark the link "manual review". Automate only where a platform accepts email. |
| Trademark notices | Let the owner enter a registered trademark (number, country, owner). Add a trademark notice template for counterfeit listings and fake stores. Hide trademark reports for owners without one and say why. |
| Lookalike domain scanning | Check domains that resemble the brand name (added or swapped letters, other endings) for stores that copy the brand. |
| Fake store evidence pack | For each fake store: screenshots, domain, host, registrar, matching photos and listing prices. |
| Approval before filing | The owner approves each report. Offer automatic filing only for matches above a confidence level the owner chooses. |

**Shopify app**

- Register a Shopify Partner account (one-time fee) and create the app. Check Shopify's current requirements before building.
- OAuth install flow with read access to products and images. Import the catalog as the reference set and re-sync when products change.
- The mandatory privacy webhooks so a store can request or delete its data.
- An embedded page in the Shopify admin that shows findings and lets the owner approve reports. It reads from the same backend as the SentryVo dashboard.
- Billing through Shopify's billing for these customers, if Shopify allows payouts to the owner's country. Confirm before building; otherwise use the Paddle plans.
- Store each shop domain on the user record, so a store and a SentryVo account are one customer.
- Submit for Shopify's app review only when the brand features above work. Do not list the app earlier.

## Rules Claude Code must not break

1. **No fake results.** Never show invented links or mark a link removed unless the strict check confirms it (404, 410 or a dead domain). A link still online stays "still online".
2. **Major platforms are never emailed.** Bluesky, Discord, Twitch, Telegram, Vimeo and the others in MAJOR_PLATFORM_REPORT_LINKS stay in manual review with the official report link.
3. **Site emails are exact.** Keep the plus-sign fix: never put an email in a URL query string, and keep `cleanSiteEmail` and the startup repair. Sites on the site-email list get one consolidated notice with all links.
4. **Own content is never reported.** Keep the own-content list, subdomains and company families.
5. **Repeat limits stay.** Re-report after 7 days, at most 8 notices per link, with a "Reminder" subject after the first.
6. **Test orders never create customers.** Keep the test-mode guard in the payment webhook.
7. **No hardcoded payment provider.** Keep Lemon Squeezy handling until existing subscribers have moved, add Paddle beside it behind one interface, and do not delete the old webhook yet.
8. **No new adult-content customers.** The Terms and the signup form must say SentryVo does not serve adult content. Existing adult clients are ended with notice, not deleted without warning.
9. **Notices stay truthful.** Notices keep the good-faith statement and ownership wording, and never include the customer's personal details beyond what the law requires.
10. **Work safely.** Never commit .env or secrets. Make small commits and push to main. Render may need a manual deploy afterwards. Test scans against a local Postgres copy before pushing.
11. **Update SYSTEM_NOTES.md** after every change, because the owner also edits the project by hand.

## Open decisions

Claude Code should use the default in brackets for any item the owner has not answered, and list what it assumed.

- [ ] Final prices and limits in the Packages table [use the table as written]
- [ ] Paddle approval status and the date billing can move [keep Lemon Squeezy code, add Paddle beside it]
- [ ] Notice period for ending adult clients [30 days, scanning continues until then]
- [ ] Whether to offer a free trial or only the free scan [free scan only]
- [ ] Whether the $80 Fiverr monthly offer stays [leave it unchanged]
- [ ] Business address for the footer and Terms [leave the operator name and country only]
- [ ] Product name [keep SentryVo]
- [x] Refund window [14 days on the first payment]
