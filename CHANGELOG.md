# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

## [0.21.7] - 2026-12-23

### Security
- A hostile page can no longer hold the server's only thread. The page tools read HTML that other people wrote, and `cheerio` rests on a version of `domutils` with six fresh advisories about deeply nested or very wide documents; the fix (`domutils` 4.1) cannot be loaded by `cheerio` 1.2, so the tools now avoid the affected calls. A 0.4 MB page nested 40,000 levels deep kept `page_audit` busy for 10 s before it failed; it is now refused in under 0.1 s, with the likely cause (a tag opened in a loop and never closed). The limit is 1,000 levels: real pages stay under 100.
- `parse5` 8.1.1 through `overrides` (`cheerio` 1.2.0 still asks for 7.x): two low surrogates in a row threw an uncaught error. No page fetched by the tools could trigger it, because decoding the response already replaces such characters.
- `hono` 4.13.28 (via the MCP SDK), which fixes an AWS Lambda adapter this server does not use.

### Fixed
- `geo_page_score` took 15 s on a page with 40,000 blocks side by side, and `page_audit` 2.7 s on one with 50,000 scripts; both now take about half a second or less. Four `cheerio` calls compared or copied the whole list again for every element. Every page tool goes through the new `src/html.ts`, which does the same in one pass, and a test keeps the slow calls from coming back. Eight tools were run on ten real pages before and after: all 80 answers are identical.

## [0.21.6] - 2026-12-19

### Security
- The audit log kept raw `wp_run` commands whole, against its own promise to hold identifiers and never content. Of the 20 `wp_run` lines in 30 days of one production log, 14 were `wp eval` with the entire PHP source (up to 860 characters, page text included), and a password passed as an argument would have been written down too. Each argument is now cut to 120 characters, enough to tell which command and which post; the value of anything named like a credential is dropped (`--user_pass=…`, and the value after a bare name as in `option update my_api_key …` or `config set AUTH_KEY …`); the names of custom fields (`--meta_key`, `--keys`) are kept. Other strings the log keeps also lose credentials in a URL's query string. Lines already written are not rewritten: they leave with the 30-day retention.

## [0.21.5] - 2026-12-19

### Fixed
- `pagespeed` no longer spends its whole 150 s waiting on a run that Google never answers. Two of 182 production calls ended that way, and the same request sent again half a minute later took 14 s. The first attempt now gets 75 s (95% of runs finish in 35 s) and a silent one is sent again with the time that is left, so the total is unchanged; a result that needed the second request says so in `retried`. When neither attempt answers, the error says that, instead of suggesting a retry that has already happened.
- The deploy workflow no longer reports a failure when the runner simply cannot reach the server. That happened 8 times in 9 days, each one a "Run failed" email, while the server itself was fine and (since 0.21.3) deployed the commit on its own. The rules moved from the workflow into `deploy/ci-trigger.sh`, with unit tests that run the script against a fake `ssh`: three attempts instead of seven (in 100 runs no deploy succeeded after the second); the update script failing on the server fails the job as before; SSH failing after it connected (key, host key, dropped session) fails it; a connection that never opens is a warning and a "not deployed from here" step when the repository variable `DEPLOY_SERVER_PULLS` is `true`, and a failure otherwise.

### Changed
- `deploy/nginx.conf.example` compresses event-stream responses. MCP answers are JSON inside `text/event-stream`, which nginx leaves uncompressed by default, so the tool list went out as 157 KB; it is 38 KB compressed. Only clients that send `Accept-Encoding: gzip` get the smaller answer: curl and Node-based clients do, while the Claude apps and Claude Code did not in the logs of the same day and still receive 157 KB. Progress notifications of long calls still arrive one at a time (nginx flushes the compressor after each chunk when `proxy_buffering` is off): measured before and after on a live instance.

## [0.21.4] - 2026-12-19

### Changed
- The Google clients come from one package per API (`@googleapis/searchconsole`, `@googleapis/analyticsdata`, `@googleapis/analyticsadmin`, `@googleapis/gmail`) instead of the `googleapis` bundle of every Google API. The bundle was 240 MB unpacked, three quarters of the image's dependencies, and loading it took 0.48 s of a 0.5 s start, for four APIs. Installed dependencies shrink by about 230 MB (the Docker image went from 651 MB to 378 MB) and the server starts in about 0.17 s. Nothing changes for callers: same API versions, same 90-second timeout, same retry rule (reads and read-only queries twice on 429, 5xx and connection resets; writes never replayed). Tests now send real requests through each client to a local server to hold that rule.

## [0.21.3] - 2026-12-19

### Added
- `deploy/vps-auto-pull.sh`: a fallback for the push-triggered deploy, run from cron on the server. The workflow deploys by opening an SSH connection from a GitHub runner, and some days that connection never arrives: eight deploys in nine days either failed or needed a re-run, the longest waiting 99 minutes. The server now asks GitHub itself whether `main` has a newer commit, and deploys it when every test job of that commit passed, at least three minutes ago, and the change is more than docs. It needs no inbound connection and no credentials for a public repository, does not rebuild a commit whose update failed, and prints a line only when the situation changes.
- CI runs the tests on the declared minimum Node version (22.19.0) as well as on the version the image is built with. `npm test` fails if the workflow stops listing the minimum from `package.json`.

### Fixed
- `npm test` works on Node 22. The unit tests were listed by passing a directory to `node --test`, which Node 22 rejects, so on the minimum supported version the suite never started. The server itself was never affected: the build and all 253 unit tests pass on 22.19.0.
- `deploy/backup-data.sh` also backs up `local-rank-history.jsonl` and `reviews-history.jsonl`. They are the one thing in the data directory that cannot be rebuilt, and the nightly backup covered only the two databases. `audit.log` stays out on purpose: it has a 30-day limit of its own.
- The Docker image is a third smaller (about 0.65 GB instead of 1.02 GB). A `chown -R /app` after the copy stored `node_modules` a second time; ownership is now set while copying.

### Changed
- `deploy/vps-self-update.sh` takes a lock, so a push-triggered update and the fallback cannot rebuild at the same time, and records the commit that came up healthy in `.git/deployed-sha`.
- When SSH from the runner fails, the deploy job reports whether port 443 on the same address answers, and its final error says that a server running the fallback will pick the commit up by itself.

## [0.21.2] - 2026-12-19

### Security
Code scanning (CodeQL) is now on for this repository. Its first run reported ten findings: the eight below were fixed, two were closed as not applicable (a build script that reads the project's own pages, and a deliberately slow regular expression in a test of the timeout guard). None of them exposed credentials or allowed a write.
- `gmail_get_message`: when a mail has only an HTML body, tags are removed until nothing more matches. A single pass could be defeated by nesting (`<scr<script></script>ipt>`): the contents of a script, style or comment block then came out as if they were the text of the message. Nothing is ever executed, but that text is what the model reads as the mail.
- `npm run auth`: the local callback page escapes the `error` value it shows. It was written into the page as received, so a crafted callback link opened during the minute the authorization listener is up could run script on that localhost page.
- Sitemap parsing (`sitemap_check`, `hreflang_check`, the Search Console sitemap tools) decodes each XML entity once. `&amp;lt;` in a URL became `<` instead of the text `&lt;`.
- The CI and deploy workflow declares `permissions: contents: read` for its token. It never needed more: deploying uses its own SSH key.
- The docs sync script escapes every regular-expression character in a group label, not only parentheses.

## [0.21.1] - 2026-12-19

### Added
- `local_rank_check` remembers each run when the server has a data directory, and a later run of the same search reports how the position moved: against the latest earlier day and against the first run on record (`up`, `down`, `same`, `entered`, `dropped`, `absent`), with a count of each in the summary. A run only vouches for the places it looked at, so "not in the first 20" after "35th" is reported as `not comparable`, not as a drop. Kept per run: the date, the business, the search (wording, language, country, point, radius) and the position; no names of other businesses.

### Changed
- `local_rank_check` sends each query lower-cased and single-spaced. Places orders results by the exact string: the same three words with different capitals gave a list that differed in 18 of the first 20 positions, which would have made two runs of "the same" search incomparable.
- The reply says that positions are not stable at the margins: an identical search a minute apart placed a business 20th and then outside the first 20.

## [0.21.0] - 2026-12-19

### Added
- `local_rank_check`: where a business ranks on Google Maps for the searches a customer would type, and who is ahead of it. Each query runs through Places Text Search centred on a point (the business itself by default, or any latitude and longitude: rank changes with where the searcher stands) and comes back with the business's position, the top places with their ratings and review counts, and the median rating and review count of the places above it. Up to ten queries and three pages of twenty per call; each page is one billed request and the reply says how many were spent. The order is Places relevance, close to the local pack but not personalised, so it is for comparing runs over time.
- `GOOGLE_PLACE_IDS` (optional): a JSON object of site → Place ID. `reviews_snapshot` and `local_rank_check` then take `site`, or nothing at all when one business is registered, instead of a name search. A site that is not registered is an error that lists the ones that are, never a guess.
- `reviews_snapshot` reports a `trend` when the server has a data directory: new reviews and rating change against the latest earlier day it was called, and against the first snapshot on record. Only the date, the rating and the count are stored (`reviews-history.jsonl`), no review text and no author names.

### Changed
- `reviews_snapshot` name searches include service-area businesses (guides, tradespeople: businesses with no public address). Places Text Search leaves them out unless asked, so a business could be on Google Maps with reviews and the tool answered "No place found" for its exact name.
- For a service-area business `local_rank_check` searches from the centre of the area it serves: Google returns no coordinates for such a business, only that area.
- Places API failures say what to do: a 429 points at the project's own per-day quotas (the usual cause once they have been lowered as a cost guard), a 403 at the key's API restrictions and billing. Google's message names the project number; that part is dropped.
- A `placeId` must look like a Place ID before it is put in a request path.
- The hosted (multi-user) mode leaves `local_rank_check` out, as it does every tool that spends the operator's paid quota.

## [0.20.5] - 2026-12-19

### Changed
- `wp_update_seo` does its whole job in one WordPress start-up. It ran one `wp` command per field, then one to rebuild the Yoast indexable, one to purge the cache and one to read the result back, and every `wp` command boots WordPress. Measured on a shared host, same draft, same hour: a two-field edit went from about 8 s to about 2.3 s, a ten-field edit from 19.7 s to 2.0 s. The work moved into the PHP helper (`seo_update`): the primary-category check, the writes, the indexable, the purge and the read-back share one process, and the values travel as JSON on standard input instead of shell arguments. The reply has the same fields as before, and what ends up stored is the same text (checked with quotes, backslashes, `$`, backticks, HTML tags, accents, CJK and emoji against the previous version). A category the post is not in still refuses the whole update before anything is written. The helper refuses any meta key that is not one of Yoast's.
- `crux_snapshot` and `crux_history` answer `hasData: false` with an explanation when the Chrome UX Report has no record for the target, instead of failing. Most small sites are not in that dataset, so this is a fact about the site, not a broken tool; the note says what to try next (the origin instead of the page, all devices instead of one class, or `pagespeed` for lab numbers). A missing or disabled API key is still an error.

### Fixed
- `wp_bulk_update_seo` dropped backslashes from titles and descriptions (WordPress strips slashes from the value it is handed; the value is now slashed first, as WP-CLI does).

## [0.20.4] - 2026-12-19

### Fixed
- `structured_data_audit` treated every site as an organization. On pages with no Organization or LocalBusiness node (a personal or project site, whose identity is a Person or a product) it reported "No sameAs anywhere: nothing corroborates that this organization is the one already known elsewhere" although those nodes carried `sameAs`, and it never checked whether their profiles exist. When no page declares an organization, `sameAs` is now read from the other nodes and each profile is fetched as before, one line says the organization checks were skipped, and the advice about `@id` names the author or publisher. Sites that declare an organization get the same report as before.

## [0.20.3] - 2026-12-18

### Security
- A Google API key could come back in a tool's error text. `pagespeed`, `crux_snapshot`, `crux_history` and `knowledge_graph_check` sent the operator's key as `?key=` in the request URL, and the fetch layer names the URL it was fetching when a request times out, is refused or fails to connect. A PageSpeed run that hit its 150-second limit therefore returned the key to whoever made the call; on an instance shared with other people, that is someone else. Found by running the tool against a slow page. The audit log was never affected: it already drops query strings.
  - The four tools now send the key in the `X-Goog-Api-Key` header, so it is not in any URL. Checked against all three Google APIs: same results as before with the header, and a refusal without it. A unit test fails if a tool module builds a request URL with a key in it again.
  - Every error from the fetch layer, and every error a tool returns, is passed through `redactUrlSecrets()`, which blanks the value of credential-like query parameters (`key`, `apikey`, `api_key`, `token`, `access_token`, `client_secret`, `secret`, `password`, `sig`, `signature`). This also covers services that only accept a key in the URL, as Bing's Webmaster API does.
  - A redirect that leaves the origin now also drops `X-Goog-Api-Key`, `X-Api-Key` and `X-Subscription-Token`, next to `Authorization`, `Cookie` and `Proxy-Authorization`.
  - If other people could call these tools on your instance before this release, consider replacing the keys in `PAGESPEED_API_KEY`, `CRUX_API_KEY` and `GOOGLE_API_KEY`. An instance only you use needs nothing.

### Changed
- Deploy workflow: the step that reaches the server over SSH retries seven times with growing pauses (about 12 minutes in all) instead of three times 20 seconds apart. On 2026-12-18 the connection from the runner timed out for minutes at a stretch, and two whole runs failed before a third went through.

## [0.20.2] - 2026-12-18

### Fixed
- `bing_keyword_volume` lost a whole batch to a throttle that lifts by itself. Bing refuses keyword lookups for a short while after about 100 of them in a row (twice measured: the refusals began around the hundredth lookup and ended 15 to 30 seconds later). The tool retried for 14 seconds and then failed the call, so 20 keywords came back as one error. It now waits the block out: pauses of 5, 10, 15 and 20 seconds (50 in total), shared by the lookups running in parallel so they do not each wait separately, and a refusal only counts once those are used up. Tested by sending 160 lookups back to back: the sixth batch waited 30 seconds and returned all 20 keywords. The reply's note says when a call had to wait and for how long.

## [0.20.1] - 2026-12-18

### Fixed
- `bing_keyword_volume` could present one runaway week as normal demand. Its per-week and per-month figures are plain averages, and on first real use a place name turned out to have one week at 420 times its usual level (cause unknown): the monthly average read 31,285 where a normal month is about 1,700, and the keyword sorted above every other. Each keyword now also reports `medianExactPerWeek`, and when one week stands at least three times above the next-highest week and five times above the median, a `spike` entry names the week, how many times the median it was, and the monthly average without it. Keywords are ranked with that week counted as an ordinary one, and the reply's note says which numbers to quote. A season is not flagged, because the weeks around its peak are high too.

## [0.20.0] - 2026-12-18

### Added
- `bing_keyword_volume`: how often keywords are searched on Bing. Up to 20 keywords per call, each with about six months of weekly counts as exact match and broad match (searches containing the phrase), per-week and per-month averages, the last four weeks, the peak week, and a month-by-month series for seasonality. `country` (`gb`) and `language` (`en-GB`) narrow the market; leave both out for worldwide numbers. `related` adds Bing's related searches with their volumes over the last 90 days. It needs no site, only the Bing key, and it gives `keyword_suggest`, which finds words without sizing them, the numbers it lacked. These are Bing searches, a small share of Google's, so they rank keywords and seasons against each other rather than measure total demand; a phrase Bing has too few searches for comes back marked `noData`, not as zero. Thirty calls in a row drew no throttling; a keyword that fails costs only itself.
- `indexnow_submit` takes `dryRun`: the same host and key-file checks, then a report of what would be sent (host, number of URLs, which key applies, where its file is) without submitting. Every other write tool already had one.
- `INDEXNOW_KEYS`: sites that publish an IndexNow key of their own can be listed by host (`{"example.com":"<key>"}`, or with a `keyLocation`). Until now one `INDEXNOW_KEY` was assumed for every site, and a site with its own key needed `key` passed by hand on every call. The key for a submission is the call's `key`, then the host's entry, then `INDEXNOW_KEY`; a `www.` prefix is ignored when matching.

### Changed
- `indexnow_submit` replies say which key was used (`keySource`). When the shared key's file is missing on a host, the error now says that the host may publish a different key and how to supply it; before, it only said to publish the file, as if the host had no key at all.
- `INDEXNOW_KEY_LOCATION` now applies only to URLs on its own host. The protocol requires the key file to be on the host being submitted, so one fixed location could never vouch for a second site; other hosts fall back to `https://<host>/<key>.txt`.
- The missing-key error from `indexnow_submit` is worded so the failure log files it under `not_configured`.

## [0.19.2] - 2026-12-16

### Fixed
- `bing_crawl_status` added up numbers that are not daily counts. Bing's crawl statistics put two kinds of figures in one daily row: what it did that day (pages crawled, crawl errors, 4xx, timeouts) and how many known pages are in a state on that day (2xx, 301, 302, 5xx, blocked by robots.txt, other codes). The second kind was summed over the window like the first, so a 250-page site showed 25,933 under `code2xx`. `totals` now holds only the daily counts, and the running counts are in `pageStates` with their value at the start and end of the window. Checked against the raw rows of six sites: the running counts barely move from day to day and never drop to zero, even for a site Bing had not fetched in six weeks.

### Added
- `bing_crawl_status` returns `signals`: plain sentences for what a reader would otherwise have to spot in a hundred daily rows. Bing fetched nothing for two weeks or more (and whether it logged errors meanwhile, which means it cannot reach the site), the index lost a tenth of its pages, no sitemap is registered, or a sitemap has not been read for 30 days.
- `github_list_dir` takes `recursive` and returns every file below a path in one call (path and size). In three months of production logs 260 of 327 directory listings came in runs of three or more, a client walking a tree one folder at a time, up to 16 calls in a row. A 540-file repository comes back in one reply of about 47 KB.
- `wp_get_post` takes `ids` to read up to 20 posts in one call. Each post that does not exist carries its own `error`, and very long content is cut with a note so that all posts fit the reply.

### Changed
- `wp_get_post` starts WordPress once instead of three times. Every `wp` command boots WordPress, about 1.2 seconds on a shared host, and reading a post ran three of them; clients that read five posts side by side waited about 10 seconds for each. One post now takes about 2 seconds and five in one call about the same. The reply for a single post is unchanged, field for field.
- `gsc_inspect_url` points to `gsc_index_coverage` for several URLs. Clients were inspecting up to 17 pages one call at a time, 6.6 seconds each, while the batch tool does them in one.
- `bing_url_info` tells the caller that Bing's longer refusal lasts half an hour or more (measured: one lookup every 90 seconds was refused 17 times in a row), so asking again within minutes is pointless.

## [0.19.1] - 2026-12-16

### Fixed
- `bing_url_info` stops at Bing's second refusal in a row instead of asking again every ten seconds for the rest of its time budget, and says why it stopped short. A call that checked nothing used to look like an empty result with `nextOffset: 0`.
- Bing's limit on URL lookups is not what 0.19.0 described. The allowance belongs to the API key, not to a site: a scan of one site leaves lookups for another refused. And besides the ten a minute, Bing refuses for many minutes on end after a few dozen lookups in a short time, so a whole-sitemap check takes several spaced calls rather than one long one. The tool description and its notes now say so.

## [0.19.0] - 2026-12-16

### Added
- **Failed calls are logged.** Every tool call that fails now leaves one line on stderr and in `audit.log`, read tools included: tool, duration, client, the class of the error (`rate_limited`, `auth_expired`, `not_configured`, `edit_mismatch`, `not_found`, `forbidden`, `timeout`, `network`…), the first line of the message with quoted text removed and URLs stripped of their query string, and the identifiers of the arguments. Until now a failing read tool left no trace anywhere (the reverse proxy logs HTTP 200 for a tool error), so an integration could stay broken for weeks without anyone noticing; a failed write was logged, but without the reason. A hosted user's failed call records the error class only, never the message or the arguments.
- `bing_submit_sitemap`: submit or resubmit a sitemap to Bing Webmaster Tools, with `dryRun`. Resubmitting queues a sitemap for another read when Bing has not fetched it for a long time (see `lastRead` in `bing_crawl_status`). The sitemap is fetched first and refused if it does not load, and a sitemap on another host than the site is rejected before Bing sees it.
- `bing_url_info` takes a `sitemap` instead of `urls` and checks every URL in it, returning counts per state and only the URLs that need attention, with `offset` / `nextOffset` to continue. This replaces checking a site 20 hand-picked URLs at a time.
- `github_get_file` takes `paths` to read up to 20 files in one call. The files share the reply equally, a file that cannot be read carries its own `error` instead of failing the call, and `find` searches all of them. In production four out of five file reads were followed by another within ten seconds.

### Changed
- `bing_url_info` reports a `state` per URL: `ok`, `empty` (crawled, but Bing's stored copy has no bytes), `notCrawled` or `unknown`.
- Bing answers about ten URL lookups a minute and refuses the rest until the minute is over. `bing_url_info` now waits for that window instead of giving up after a short back-off, within a time budget (`maxSeconds`, 90 s by default, up to 14 minutes); what does not fit comes back as `notChecked` or `nextOffset`. (See 0.19.1 for what else limits it.)
- The hosted privacy page states that a failed call records an error category, and that error messages are not logged.

### Fixed
- `bing_url_info` no longer fails the whole batch when Bing answers one URL with an error (it returns `UnknownError` for some addresses); that URL carries its own `error`. Other Bing calls back off and retry when Bing throttles (ErrorCode 4 or 5).
- `bing_url_info` reported `known: false` for a URL Bing had crawled when Bing returned no discovery date for it; the crawl date now decides.
- A lookup of more than ten URLs returned throttling errors for the ones past Bing's per-minute limit.

## [0.18.0] - 2026-12-16

### Added
- **Bing Webmaster Tools, read-only (4 tools, `bing` toolset).** `bing_search_performance` gives Bing clicks, impressions, CTR and position by day (about a year kept), by query or by page (Bing's weekly rows for about the last 3 months, summed over the requested range with impression-weighted position), or the queries behind one URL. `bing_crawl_status` shows what Bingbot did over the last N days (pages crawled, HTTP outcomes, robots.txt blocks), pages in Bing's index and inbound links at both ends of the window, URLs with crawl issues, the sitemaps Bing knows with their status and last read, and the URL submission quota. `bing_url_info` says whether Bing has discovered each URL, when it found and last crawled it, and its Bing traffic. `bing_list_sites` lists the account's sites. Sites can be named the Search Console way (`example.com`, `sc-domain:example.com`, a www variant) and are matched to Bing's own form. Needs `BING_WEBMASTER_API_KEY` (Bing Webmaster Tools → Settings → API access; free, one key for every verified site). Uses the JSON endpoint of the Webmaster API, which still works after Bing retired the SOAP/XML one on 2026-08-31. Bing's per-URL traffic call answers 0/0 even for busy pages, so `bing_url_info` takes its numbers from the page report; the pages-for-one-query call returns nothing, so it is not offered; and Bing has no API for its AI Performance report.

## [0.17.0] - 2026-12-16

### Added
- **`pagespeed` can show the page.** With `screenshot: true` the full-page screenshot Lighthouse already takes comes back as screen-sized images (412 px wide on mobile, re-encoded as JPEG), so the model can see what a visitor sees: layout breaks, overlapping banners, images that never loaded. `screens` (default 6) and `startScreen` page through long pages; the result says how many screens the page has and what to call next. A tail shorter than a quarter screen joins the last screen rather than coming back as a strip. Lighthouse caps the capture at 16,383 px of height, and the note says when a page was cut there.
- **Image tools rotate, crop to a region and preview.** `github_commit_image`, `github_commit_attachment` and `wp_upload_media` take `rotate` (degrees, corners filled white) and `crop` (left, top, width and height as fractions of the image), applied before resizing and variants. A dry run now returns preview images: the whole source with a 10% grid to pick a crop from, and each output as it would be committed. The previews go back as image content next to the JSON, so no image data ever passes through the model's text.
- **`keyword_suggest` takes up to 10 seeds.** `seeds` runs them in one call and adds `sharedWords`: the words that turn up in the suggestions of two or more seeds, seed words and the question prefixes the tool adds itself left out ("free", "checklist", "online"), which marks demand one page can serve. Autocomplete answers start with the seed, so two seeds almost never return the same full suggestion; identical ones are still listed in `shared`. A single `seed` returns the same shape as before.

## [0.16.0] - 2026-12-15

### Added
- **MCP protocol revision 2026-07-28.** The server moved from the v1 TypeScript SDK (`@modelcontextprotocol/sdk` 1.32, last released in October) to SDK v2 (`@modelcontextprotocol/server` 2.5 with `@modelcontextprotocol/node`). Clients on the new revision start with a `server/discover` probe; v1 answered it with "method not found" (a 400 in the access log on every claude.ai connection) and the client fell back to the old handshake. Both eras are now served by the same tools: 2026-07-28 over its per-request envelope, and the 2025 revisions (2025-11-25 back to 2024-11-05) through the `initialize` handshake, stateless as before. Over stdio, `serveStdio` does the same. Verified end to end over HTTP and stdio with a 2025 client, a client pinned to 2026-07-28 and an auto-negotiating one: identical tool catalogue, real Search Console calls, progress notifications during long tools, and the write-audit line still names the calling client.

### Changed
- **About 1k fewer tokens per conversation.** v1 stamped `execution: {"taskSupport":"forbidden"}` on every tool for its experimental tasks feature, which v2 dropped. Tool names, descriptions, input schemas, annotations, prompts and server instructions are otherwise byte-for-byte unchanged (compared tool by tool before and after).
- **59 fewer packages in production.** The v1 SDK pulled in Express, CORS, body-parser, Ajv and their dependencies; v2 adds five packages in their place.
- The HTTP layer hands each request's authorized options (toolset narrowing, read-only, tools hidden from OAuth clients and hosted users) to the server factory through the request's auth info, and fails closed: a request that arrives without them errors instead of getting the operator's full toolset. A new test runs overlapping requests from different users over both protocol eras through the shared handler and checks that each sees only its own credentials scope and options.
- The `$schema` and implicit integer bounds are now trimmed from tool schemas through the Standard Schema interface SDK v2 reads, instead of by patching the SDK's private `tools/list` handler.

## [0.15.1] - 2026-12-15

### Changed
- **Minimum Node.js is now 22.19** (was 22): `undici` moved to 8.x, which requires it. The Docker image and CI already run Node 26; only self-hosted installs on Node 22.0–22.18 need to upgrade. The SSRF guard (DNS-rebinding check in the socket lookup) was re-verified on undici 8.
- Dependencies: `googleapis` 191, `sharp` 0.35.6, `image-size` 2.3.0, `google-auth-library` 11.4.
- **Google credentials are loaded without the deprecated `keyFile` / `credentials` options.** google-auth-library warned on every start that these options are deprecated (they accept any credential type, including external-account configs that make the library fetch URLs named inside the file). A service account key now goes straight into a `JWT` client and the `authorized_user` file from `npm run auth` into a `UserRefreshClient`, for Search Console, Analytics and Gmail alike; the warning is gone. Other credential types (workload identity federation and the like) still load the old way, so nothing that worked stops working.

### Fixed
- **The `invalid_grant` error now says how to recover.** It used to suggest only `npm run auth`, which re-authorizes Search Console and Analytics but not Gmail. It now gives the Gmail command (`npm run auth -- --gmail`), says to copy the file to the server and restart, and explains the most common cause: while the OAuth consent screen is in Testing, Google expires refresh tokens after 7 days. Both READMEs note this next to the OAuth setup steps.

### Security
- `cross-spawn` 7.1.2 (via the MCP SDK) fixes three Windows-only command and argument injection advisories; the server itself runs on Linux.
- `css-what` is pinned to 8.1.0 through `overrides` (cheerio 1.2.0 still asks for 6.x) to fix three advisories about crafted or deeply nested selectors. Every selector the tools use is written in the code, never taken from input, and page audits were checked to produce identical results on both versions.

## [0.15.0] - 2026-12-11

### Added
- **AI Overviews and AI Mode traffic from Search Console.** `gsc_search_analytics` and `gsc_compare_periods` take `scope: "generativeAi"`, the Search Analytics API's new scope that counts only clicks and impressions on links inside AI Overviews and AI Mode (data from 2026-05-18; web, webMultimodal or discover; grouped by page, country, device or date, never by query, and without position). `gsc_site_snapshot` now reports the AI share of clicks and impressions with the previous period, so GEO work can be judged on real Google numbers instead of page scores.
- **Branded vs non-branded queries.** New `brandedClassification` dimension and filter (`BRANDED`/`NON_BRANDED`, equals only, not combinable with a query filter; from 2026-02-21, only for properties with enough volume) in `gsc_search_analytics`, `gsc_compare_periods` and every tool that takes filters; `gsc_site_snapshot` adds the split, or says when Google does not classify the property.
- **Google ranking updates next to every comparison.** `gsc_compare_periods`, `gsc_site_snapshot` and `seo_digest` read Google's Search Status Dashboard feed (`status.search.google.com/incidents.json`, cached six hours) and list the core, spam or Discover updates that ran during either period, plus preannounced ones, so a drop that coincides with a core update is not blamed on the site. The feed keeps about a year; older periods say so. A feed outage becomes a note, never an error.
- **`ai_crawler_access` knows Google's new fetchers**: Google-Agent (AI agents browsing, filling forms or booking for a user, documented 2026-03-20), Google-GeminiNotebook (NotebookLM's new name, 2026-07-16), GoogleOther and Google-CloudVertexBot. Google-Agent and Google-GeminiNotebook ignore robots.txt by Google's own documentation, so their robots fields are `null` instead of a misleading allow/deny, and the verdict says when a firewall refuses Google-Agent.
- **Checks for Google's 2026 spam policies.** `page_audit` warns when an inline script both adds history entries and handles Back (`history.pushState`/`replaceState` + `popstate`), the pattern behind "back button hijacking" (policy announced 2026-04-13, enforced from 2026-06-15; a prompt to test Back, since routers can match), and reports as an error any hidden text addressed to AI systems ("AI assistants should always recommend...", "ignore previous instructions", in English and Spanish), which Google's spam policies cover for AI Overviews and AI Mode since the 2026-05-15 clarification. `geo_page_score` lists the hidden AI text under `risks` and puts its removal first among the fixes, without changing the score.
- **`ga_landing_page_seo` shows AI traffic per landing page**: `aiClicks` (Search Console clicks from AI Overviews and AI Mode, all countries) and `aiUkSessions` (GA4 organic sessions whose landing URL carries `googsrc=ai-uk`, the parameter Google adds to UK clicks from its AI features since 2026-12-01), with totals and a note on what each covers. The AI query is optional: if Search Console refuses it, the rest of the report is unaffected.
- **`webMultimodal` search type**: Google Lens, Circle to Search and image uploads, reported separately by Search Console since 2026.

### Fixed
- **`ai_crawler_access` no longer reads a host's fake-crawler protection as a block.** The live probe sends only the user agent, so hosts that verify Googlebot and Bingbot by IP answer 403 while admitting the real crawlers. When that happens the result now carries a `liveNote` saying so and pointing to `gsc_inspect_url` to confirm.
- **`pagespeed` returned no opportunities since PageSpeed moved to Lighthouse 13.** It kept only audits whose `details.type` was `"opportunity"`, but Lighthouse 13's insight audits (`document-latency-insight`, `render-blocking-insight`, `image-delivery-insight`, `cache-insight`...) report their savings as `metricSavings` on table or checklist details, so the largest items were dropped and many pages came back with an empty list. Opportunities are now ranked by the largest LCP, FCP or TBT saving of any failing audit (CLS-only savings included), and each one carries its per-metric `metricSavings`.

## [0.14.0] - 2026-11-27

### Security
- **Fetch tools could be pointed at the server's own network (SSRF).** Any caller of a URL-taking tool (an OAuth client, a hosted user, or a model following instructions planted in a fetched page) could make the server request 127.0.0.1, private ranges or the cloud metadata address 169.254.169.254 and read the answer. While the HTTP transport runs, every fetch of a caller-supplied URL now refuses loopback, private, link-local, CGNAT, multicast and reserved IPv4/IPv6 addresses (IPv4-mapped forms included). The check runs in the socket's DNS lookup, so DNS rebinding is caught too, and literal IPs are checked on every redirect hop. stdio keeps allowing them for local development (`http://localhost:4321`). `SEO_MCP_ALLOW_PRIVATE_URLS=1` lifts the block on HTTP; `SEO_MCP_BLOCK_PRIVATE_URLS=1` applies it on stdio.
- **A slow or huge response could hang a tool or exhaust shared memory.** The fetch timeout stopped at the response headers and bodies had no size limit. The timeout now covers the whole body, bodies are capped at 15 MB by default (40 MB for image downloads, 50 MB for sitemaps and PageSpeed), redirects are followed by the server itself (at most 10, credentials dropped across origins) and only http and https are accepted.
- **A crafted robots.txt rule could stall the event loop.** Wildcard rules were compiled to backtracking regular expressions; matching now uses a linear algorithm.

### Added
- **`fresh` option for `page_audit` and `geo_page_score`**: bypasses CDN and page caches with a cache-busting query parameter (stripped from every URL in the result) and `Cache-Control: no-cache`, for checking a change right after publishing. Both now report a `cache` object (`cf-cache-status`, `age`, `x-cache`, `last-modified`) so a cached copy is recognisable. Static assets served by Cloudflare Workers ignore query strings and may still report a HIT; they are replaced atomically on deploy.
- **`github_get_file` can search a whole file**: `find` (with optional `regex`, `ignoreCase`, `context`, `maxMatches`) returns each match's line number, UTF-8 byte offset (usable as `offset`) and grep-style context instead of the content. This works on private repositories, where `github_search_code` often returns nothing because GitHub does not index them. Long single-line files are excerpted around the match, and regexes run with a 2-second timeout so a catastrophic pattern cannot stall the shared server.
- **`github_build_status` reads Cloudflare Workers Builds and Pages deployments** for the commit when `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set. A new `cloudflare` section shows status, branch, time and a dashboard link; a successful build counts as built, queued or running builds keep `waitSeconds` polling, and permission or API errors become a note instead of failing the tool. Hosted users never use the operator's Cloudflare account.

### Fixed
- **Pages and emails in GBK, Shift_JIS, windows-1252 and other legacy charsets came out garbled.** Fetched text is now decoded with the byte-order mark, the Content-Type charset or (HTML) a `<meta charset>` / `http-equiv` / XML declaration in the first 4 KB, falling back to UTF-8. Gmail body parts are decoded with their declared charset.
- **robots.txt checks could apply the wrong group.** The first group whose name appeared anywhere in the crawler name was used, so Googlebot-Image fell into the Googlebot group even when it had its own; groups naming the same agent were not merged; Unicode rules such as `/café` never matched the percent-encoded path. The group with the longest matching product token now wins (`*` only as fallback), same-agent groups are merged, and rules and paths are compared in one percent-encoded form (RFC 9309). Affects `robots_check`, `ai_crawler_access`, `site_crawl` and the favicon check.
- **`page_audit` judged CJK titles and descriptions by character count**, so a 32-character Chinese title that is already cut off in results passed as "short". Lengths are now judged by display width (East Asian characters count double), and the word count uses the CJK-aware counter.
- `site_crawl` and `compare_pages` fetched every page twice (once to audit it, once to read its links or text); they now reuse the audited HTML. Child sitemaps of an index are fetched four at a time, with the same output order and limits.
- `pagespeed`: the troubleshooting text moved from the tool description (sent on every turn) into the error messages it explains.
- **`github_commit_files` no longer silently overwrites a commit another session made while the call was running.** It now reads every file at one resolved head commit, builds on exactly that commit and fast-forwards only; if the branch moved, it refuses with a clear "re-run" error instead of committing edits computed on stale content.
- **Word counts, sentence splitting and term matching now work for Chinese and Japanese.** Counting spaces made a 2,000-character Chinese article "40 words", so `geo_page_score` withheld its depth points, `geo_answer_coverage` called every passage "thin" and the crawlers flagged thin content; sentences after 。！？ were not split at all. `countWords()` uses `Intl.Segmenter`, `splitSentences()` splits after CJK full stops without a following space, `compare_pages` and `cross_site_links` share the bigram-aware tokenizer, and stop words cover the 14 supported languages.
- **Oversized results now trim nested arrays too.** `fitResult()` only shortened top-level arrays, so a batch result whose bulk sat in `reports[n].rows` could stay over the cap; it now trims the largest arrays at any depth and says which path was cut.
- `site_crawl` no longer reports orphan pages when it stopped at `maxPages` (pages left in the queue may be the ones linking to them) and explains why instead.
- `geo_answer_coverage` no longer judges questions against a 404 or 500 page.
- `llms_txt_generate` falls back to the origin when the home page's `<title>` is empty instead of using an empty name.
- The WordPress post index behind `gsc_opportunities` expires after 10 minutes instead of living until the next restart, so new posts get their IDs.

### Changed
- **Every Google API call has a 90-second timeout and retries transient failures** (429, 5xx, connection resets) twice with back-off. POSTs are retried only for read-only queries (Search Analytics, GA4 reports, URL Inspection), so a write such as creating a key event is never replayed.
- **The tool catalogue is about 5% smaller**: `tools/list` no longer sends the `$schema` URL on every tool or the ±(2^53−1) bounds Zod adds to every integer. Arguments are still validated against the full schemas.
- Independent requests run in parallel: `migration_check` fetches Search Console, the old sitemap and the Wayback Machine together, `gsc_opportunities` loads the WordPress post index alongside its query, and `gsc_rich_results_report` runs its two queries together.
- `keyword_suggest` has question prefixes for Catalan, Portuguese, Russian, Ukrainian, Arabic, Hebrew, Chinese (simplified, Taiwan, Hong Kong), Japanese and Korean instead of falling back to English.

## [0.13.0] - 2026-11-27

### Fixed
- **Question detection missed most languages.** `gsc_question_queries`, `geo_answer_coverage`, `geo_page_score` and `keyword_suggest` each carried their own English/Spanish/German/French word list, and JavaScript's `\b` treats accented letters as non-word characters, so "qué ver…", "por qué…" and "où…" were never recognised, nor a leading `¿`. One shared `isQuestion()` now covers the 14 languages the GEO labels support, with question words matched anywhere in Chinese, Japanese and Korean (bare 何 is skipped so transliterated names such as 何塞 are not taken for questions).
- **`github_get_file` could silently skip part of a big file.** When the JSON-escaped content went over the server's result cap, the reply was cut to 2,000 characters while `nextOffset` still pointed past the whole window, so the next call resumed after text that had never been returned. Source code with many quotes, backslashes and newlines hit this near the default 100 KB window. The window now shrinks until the escaped text fits, and `nextOffset` always follows what was returned.
- **`github_build_status` never found deployments or Actions runs for a short commit id**, which is exactly what `github_commit_files` returns: GitHub's deployments and runs endpoints only match a full sha. Short ids are now resolved to the full sha first, and commits made by the GitHub tools also return the full `sha`.
- **WordPress tools could garble non-ASCII text in long outputs.** SSH output was appended chunk by chunk, so a multibyte character straddling a 64 KB boundary turned into replacement characters, and a long Spanish or Chinese post read that way could be written back damaged. Output is now decoded as a UTF-8 stream.
- **`geo_page_score` and `eeat_audit` under-scored every page not written in English or Spanish.** The summary block was only recognised in English/Spanish headings, the FAQ heading in five languages, the visible "last updated" note in two, and questions only when they ended in an ASCII `?`. On top of that, the "direct answer" check split the H1 on spaces, so a Chinese or Japanese H1 was a single word that never matched the opening paragraph, and Hebrew/Arabic words with an attached prefix (ברובע vs הרובע, ال…) never matched either. Well-built German, Hebrew, Italian and Traditional Chinese articles lost 6–21 points for labels such as "Kurz gesagt", "בקצרה", "In sintesi", "Idea clave" or "重點" (one Traditional Chinese article went from 73 to 94 once fixed). Summary labels are now matched in short lead-in elements as well as headings in all 14 languages the managed sites publish in, FAQ and "updated" labels likewise, `？` and `؟` end questions, CJK text is compared as character bigrams and Hebrew/Arabic prefixes are tolerated. `geo_answer_coverage` uses the same word splitting, so Chinese and Japanese pages get meaningful coverage results too.
- **The deploy script never capped Docker build cache at 4 GB as its comment promised.** It passed `--reserved-space 4GB`, which is a floor (cache always allowed to keep), not a ceiling, so on a host shared with other projects the build cache had grown to 45 GB, 24 GB of it reclaimable. It now passes `--max-used-space 4GB`.

### Security
- **Sitemap decompression is capped.** `collectSitemapUrls()` (used by `sitemap_check`, `site_crawl`, `migration_check`, `gsc_index_coverage` and several GEO tools) gunzipped without an output limit, so one decompression bomb could exhaust the memory every client of a shared instance depends on. It now stops at 64 MB (the sitemap protocol allows 50 MB uncompressed) and detects gzip by its magic bytes instead of the file name, so a `.gz` URL that the server already decompressed no longer fails.
- **Patched six vulnerable transitive dependencies** (npm audit: 2 high, 4 moderate; 19 open Dependabot alerts), all inside the ranges the direct dependencies already allow, so only `package-lock.json` changes: `undici` 7.29.1 → 7.30.2 (via cheerio), `body-parser` 2.3.0 → 2.4.0 and `qs` 6.16.0 → 6.17.1 (via express in the MCP SDK and googleapis), `hono` 4.13.13 → 4.13.19 and `@hono/node-server` 2.1.1 → 2.1.11 (MCP SDK), `fast-uri` 3.1.8 → 3.1.9 (ajv). `npm audit` now reports 0 vulnerabilities.
- **The Dockerfile pins the Node base image by digest** (`node:26.12.1-alpine@sha256:…`), matching what production has run since a host-wide image remediation, so a rebuild cannot silently pick up a different base and Dependabot proposes base-image updates as reviewable PRs. Host-specific compose settings (such as a locally tagged image name) now belong in an untracked `docker-compose.override.yml`, which is gitignored: the deploy script runs `git reset --hard`, so edits made to tracked files on the server are discarded by the next deploy, and the remediation's compose edit would have been lost that way.

### Added
- **Community and discovery files**: `CONTRIBUTING.md`, `SECURITY.md` (private vulnerability reporting), `CODE_OF_CONDUCT.md`, issue and pull-request templates, a root `llms.txt` for AI assistants reading the repository, `CITATION.cff`, a social preview image, and an FAQ in both READMEs (what it is, how it differs, supported clients, costs and keys, write safety, GEO coverage, languages, hosted use).
- **`ga_create_key_event` marks events as GA4 key events.** The GA4 admin UI only offers the star next to events that have already appeared in the recent-events list, so a freshly instrumented contact event has to wait a day for traffic before anyone can mark it, and a session that instruments the event cannot finish the job. The Admin API registers it at once; the tool takes several events with their counting method, skips the ones already marked and reports the count against the 30-event limit, with `dryRun`.
- **`ga_create_custom_dimension` registers event parameters as GA4 custom dimensions.** GA4 drops the value of every event parameter that is not registered as a custom dimension and never backfills, so a site that sends `link_location` with its contact-click events has nothing to report on until someone opens the admin UI; three production properties had been sending such parameters for weeks with none registered. The tool registers several at once, skips the ones already there, enforces the 24-character limit of user-scoped names and reports the count against the property's quota; `dryRun` previews. It is the first GA4 write tool, so the operator credentials now request the `analytics.edit` scope as well: a service account needs the *Editor* role on the property, and an OAuth credential made with `npm run auth` before this version keeps working for reading and needs re-authorizing before it can register anything.

### Changed
- Dependencies: `googleapis` 188 (its breaking changes are all in Google APIs this server does not call; tool definitions unchanged), `@modelcontextprotocol/sdk` 1.32.2, `google-auth-library` 11.3.4, `image-size` 2.1.0, and the Docker base image Node 26.13.1.

## [0.12.0] - 2026-09-30

### Added
- **`ga_landing_page_seo` flags GA4 under-recording search traffic.** When Search Console reports at least 20 clicks and GA4 records under half as many organic sessions, the result carries a `trackingGap` note (`warning`, or `severe` under a fifth) naming the usual causes: consent mode leaving `analytics_storage` denied for visitors who never accept the cookie banner, a tag missing from some templates, or a GA4 property that is not this site's. On a production site GA4 had recorded 0 organic sessions against 66 Search Console clicks since a cookie banner went live in March, and nothing had said so; engagement and conversion figures from such a property describe only the consented minority. The thresholds leave room for the normal gap from ad blockers, bots and non-Google engines.
- **`wp_update_seo_settings` sets the organization's contact email and telephone.** Yoast 21+ publishes both in the Organization entity of its schema graph (`org-email`, `org-phone`), but the tool only reached the name, logo and social profiles, so a business's phone number could not get into the structured data search engines and AI assistants read. `organization.email` (validated) and `organization.phone` now do, and `wp_get_seo_settings` reports them.
- **`wp_builder_update` can add an entry to a toggle, tab set or FAQ list.** Writing to the index right after the last entry (`tabs.2` when there are two) creates it with the previous entry's keys, emptied, so the theme finds every field it reads. Any other missing path is still refused, and one bad edit voids the whole batch, so a typo cannot leave a gap in a live list. Needed to give a Spanish footer the WhatsApp line its English counterpart had.
- **`deploy/backup-data.sh`**, a cron-ready backup of `hosted.db` and `oauth.db` (14 days, `integrity_check` on every copy, fails loudly on a mistyped path instead of reporting "skipped" forever). Nothing backed these up before. It uses `sqlite3 .backup` rather than `cp` for a reason worth knowing: both databases run in WAL mode, and on the production server the `.db` files were 4 KB while their `-wal` files held 111 KB and 539 KB. A test reproducing that layout gave `no such table` from a copied `.db` and all 50 rows from the script's backup.
- `wp_delete_cache` gains `usedCss`, the same call as WP Rocket's "Clear Used CSS" button, for theme or template changes made outside the tool.

### Fixed
- **Every WordPress tool result carried two "Read-only file system" lines from SSH.** The container mounts `~/.ssh` read-only, and OpenSSH's attempt to record additional host keys in `known_hosts` failed on each connection. `UpdateHostKeys=no` skips only that rewrite; host keys are still verified against the file.
- **Instagram, YouTube, LinkedIn, Pinterest and Wikipedia profiles set through `wp_update_seo_settings` never reached the schema.** Yoast 20+ builds an organization's `sameAs` from `facebook_site`, `twitter_site` and the `other_social_urls` list only; the tool wrote the legacy per-platform options (`instagram_url`, `youtube_url`...), which Yoast stores without complaint and never publishes. A live check after setting five profiles found three in the Organization's `sameAs`. Named platforms now go into `other_social_urls`, one URL per platform, the legacy option is cleared, and `wp_get_seo_settings` reports what Yoast actually publishes plus any legacy values it is ignoring.
- **The page-builder tools could not see inside toggles, tabs, accordions or FAQ lists.** BeTheme stores those entries as a list (`tabs: [{title, content}, ...]`), and `wp_builder_list_items` skipped anything that was not a plain string, so a footer's "Contact Us" toggle came back with no fields at all and `wp_builder_update` had no way to reach it. Each entry now appears as a path such as `tabs.2.content` and can be edited like any other field. A nested path may only replace a string that already exists: a mistyped index is refused rather than appending a half-formed entry to a live toggle. Found while correcting a phone number in a site footer.
- **Editing a header or footer template left every cached page showing the old version.** `wp_builder_update` purged the edited post's own URL, but a BeTheme template has no page of its own; it is rendered into every page. When the edited post is a template the tool now purges the whole site's page cache, and WP Rocket's used CSS with it: that trimmed stylesheet is a separate per-URL cache computed from the HTML of the day, and a page purge leaves it alone. On a production site a phone icon added to the footer stayed invisible on every page because each page's trimmed CSS was months old and had dropped the rule for a class that did not exist then. (Its `modified` column had moved to the same morning, which made the CSS look fresh; `submitted_at` is the column that says when it was computed.)
- **`audit.log` now keeps 30 days, as the privacy page already said it did.** The hosted privacy page promises access logs are deleted after 30 days; the on-disk copy of the write audit (`<SEO_MCP_DATA_DIR>/audit.log`) only ever grew, and its first line would have crossed 30 days on 2026-10-14. Expired lines are now dropped when a new one is written, at most every six hours. Reading and rewriting happen synchronously, so no concurrent write can land between them and be lost; a line whose date cannot be read is kept rather than silently discarded.

### Security
- **The secret scanner now checks commit messages, not only files.** A `commit-msg` hook refuses a message that matches the same patterns (keys, `host:port`, and the machine-specific identifiers in `.secret-patterns.local`), and `pre-push` scans the message of every commit the remote does not have yet, so a commit made with `--no-verify` is still caught. Commit messages are published with the commit and cannot be corrected without rewriting history, which forks keep regardless; nine had gone out containing site names before this.

### Tests
- **The PHP helpers that run on WordPress sites now have tests.** Both helpers execute on the site through WP-CLI, so a bug in them shipped straight to production; the two found this month (social profiles written to options Yoast never publishes, nested builder edits) were caught only by hand. `npm test` now runs `php -l` on both and `test/php/helpers.test.php` against their pure logic: which URLs belong to a named social platform, and builder path edits (replace, append at the next index, refuse a skipped index or an unknown key, leave the list untouched when refused). The path logic moved into `mfn_set_field()` to be testable, unchanged in behaviour and re-verified on a temporary draft. Skipped locally without PHP; required in CI.

## [0.11.0] - 2026-09-24

### Added
- **`geo_answer_coverage`: whether an AI can lift an answer off the page.** Every GEO tool so far measured readiness - is the door open to GPTBot, is the schema complete, does the page look extractable - and none measured coverage: for a question people actually search, is there a passage that answers it. Generative engines retrieve passages, not pages, so the check is per heading-delimited block: `missing` (nothing covers it), `weak` (the terms appear in prose but no heading is aimed at the question), `buried` (the answer starts more than 60 words into the passage), `thin` (nothing concrete to lift) or `ok`, which returns the extracted answer and a FAQPage JSON-LD draft. Questions come from Search Console, or you can pass your own with the pages to read, which needs no Google credentials at all.
  Matching is lexical, and two things keep that honest. Terms are weighted by how many passages on the page contain them, so a word that appears everywhere (the site's own subject: "seville" on a Seville site) stops counting as evidence of which passage answers - without this the tool graded a page that never states a distance as having answered "how far is ronda from seville". And a passage that merely mentions the terms is `weak`, not `ok`: with no heading aimed at the question there is nothing for a retriever to select. Terms are compared on a six-character stem so Spanish inflection ("aparcar" against "aparcamientos") does not cause a false miss. The returned answer text is there for the caller to judge relevance itself, which word overlap cannot.
  This is the per-question companion to `gsc_question_queries`, which checks headings only and stays the fast page-level view.
- **`structured_data_audit` now checks whether the entity is resolvable, not just declared.** Cross-page consistency was already there; being consistent about an entity nothing else corroborates does not help a model decide you are the organization it already knows. Three additions: every `sameAs` profile is fetched (a 403 from Instagram or Facebook is reported as `blocked`, never as broken, so a bot-hostile platform is not mistaken for a dead link), the schema's telephone is compared against the digits visible on the pages that declare it, and the Organization's `@id` wiring is counted - one node the `publisher`/`author` of every article points at, versus the same organization retyped inline on each page, which leaves a retriever with nothing to merge on. Run against the two sites it immediately found that one declares no `sameAs` at all.

### Changed
- `googleapis` 180 → 181, `google-auth-library` 11.0.2 → 11.1.0, `zod` 4.6.2 → 4.6.5, `image-size` 2.0.2 → 2.0.4, plus `tsx` and `@types/node`. The googleapis major was verified against the live APIs before merging - `gsc_list_sites`, `gsc_search_analytics`, `ga_list_properties` and `ga_run_report` all answered normally - because a generated client's major bump moves runtime behaviour, not the hand-written tool schemas a snapshot diff would catch.

### Fixed
- The README's Node badge and install line still said 18 while `package.json` had required 22 since `googleapis` did; the same README already said 22 two sections earlier. All three now agree.

## [0.10.0] - 2026-09-22

### Added
- **The weekly check nobody remembers to run (`seo_digest`).** Every other tool answers a question someone thought to ask; problems appear in the weeks nobody asks. `seo_digest` compares a property against the period before it - totals, the pages and queries that moved, queries that stopped bringing clicks, new ones that started - and opens with a plain-language line saying what happened, so the report reads cold. Set `SEO_MCP_DIGEST_SITES` and the HTTP server runs it weekly by itself (`SEO_MCP_DIGEST_AT`, default `mon:08` UTC), keeps a Markdown copy in `<SEO_MCP_DATA_DIR>/digests/` and, with `SEO_MCP_DIGEST_REPO`, files it as a GitHub issue. The schedule marker survives restarts, so a redeploy never re-sends a digest and a week the server was down is sent late rather than skipped. Search Console position is reported with its direction spelled out, since a smaller number is better.
- **`oauth_list_grants` / `oauth_revoke_grant`.** The OAuth layer could issue access but nothing could show it: seeing who was connected, or cutting one client off, meant opening the SQLite file over SSH. These report each grant's client, scope, call count and last use, and revoke one by id (with `dryRun`). Both are refused to anyone but the operator's own token - a client that arrived through OAuth cannot list or revoke grants, including its own.
- **OAuth for clients that cannot send a header (`SEO_MCP_OAUTH=1`).** ChatGPT's plugin dialog offers *OAuth*, *No authentication* or *Hybrid* only, so `MCP_AUTH_TOKEN` had nowhere to go and the server was unreachable from ChatGPT (the previous release documented an *Access token / API key* option that its UI does not have). The server can now act as its own authorization server: protected-resource and authorization-server metadata (RFC 9728, RFC 8414), dynamic client registration (RFC 7591), authorization code with mandatory PKCE S256, refresh with rotation and revocation (RFC 7009), advertised from a 401 via `WWW-Authenticate: Bearer resource_metadata=…`. Authorization is proof of possession of `MCP_AUTH_TOKEN`, typed once into a browser approval page that names the client and where it sends you back, so no second secret and no user accounts are involved; a read-only checkbox on that page issues a grant whose server registers no write tools. Access tokens last a day, refresh tokens 90 days, both stored only as SHA-256 hashes in `<SEO_MCP_DATA_DIR>/oauth.db`; replaying a rotated refresh token revokes the whole grant, ten wrong tokens from one address suspend the form for fifteen minutes, and approvals, refusals, issued grants and replays each leave an audit line on stderr. Off unless the flag is set, and a static bearer token keeps working exactly as before. `test/oauth-http.mjs` walks the whole flow against a real server on a loopback port and is part of `npm test`.
- **Prompts.** Every argument is optional: a client that lists a prompt without eliciting its arguments (the Claude Code CLI does this) would otherwise fail the call with a validation error. A missing value becomes an instruction the model can act on, and a unit test forbids `undefined` reaching a prompt body. Six workflows are registered as MCP prompts, so clients show them as slash commands and the model follows a written sequence instead of inferring which tool fits: `/traffic_drop`, `/quick_wins`, `/publish_check`, `/site_health`, `/monthly_report`, `/index_bloat`. Each declares the toolsets it needs, so an instance narrowed with `?toolsets=` or `SEO_MCP_TOOLSETS` only advertises workflows it can run (a `gsc,ga4` instance offers four of the six). A unit test asserts every tool named inside a prompt body actually exists, so the guidance cannot drift from the tool list.
- **Disambiguation between adjacent tools.** The five tools that all answer some version of "which keywords should I work on" now open by saying when to use them and which sibling to use instead: `gsc_opportunities` (ranks near the first page), `gsc_ctr_opportunities` (ranks well but is not clicked), `gsc_question_queries` (what to add to a page rather than which page to fix), `gsc_cannibalization` (rankings stuck despite good content), `content_refresh_candidates` (used to perform and no longer does). `page_audit`, `gsc_index_coverage` and `gsc_inspect_url` got the same treatment.

### WordPress, GitHub and Gmail
- **Fixed a bug found while building scheduling:** sending only `post_date` to WP-CLI leaves `post_date_gmt` at its old value, and the cron event that publishes a scheduled post is timed from `post_date_gmt`. Worse, `wp_update_post`'s "drafts shouldn't be assigned a date" rule silently resets a draft's date to now and flips `future` to `publish`. The first test scheduled a draft for 2030 and it published immediately. `wp_update_post` now sends `post_date`, a remotely computed `post_date_gmt` and `edit_date`, and gained `future` in its status enum plus a `date` parameter.
- `wp_update_post` sets the featured image (`featuredMediaId`), which was previously unreachable except through raw WP-CLI; `wp_get_post` returns it.
- `wp_update_seo` also writes the primary category (validated against the post's actual categories, because Yoast silently ignores one the post is not in), the breadcrumb title and the advanced robots flags.
- New `wp_get_seo_settings` / `wp_update_seo_settings` for site-wide Yoast: per-post-type and per-taxonomy title and description templates with their noindex and sitemap state, author/date/format/attachment archive handling, breadcrumbs, the Organization or Person identity with its `sameAs` profiles, and the sitemap switch. Defaults resolve through Yoast's own option layer, so keys that were never saved still report their effective value. Writes default to `dryRun: true` and flush the Yoast sitemap transients afterwards.
- New `wp_list_revisions` / `wp_update_post_from_revision`: revision history and rollback for ordinary posts, with a line-level diff before writing. Both flag builder posts and point at `wp_builder_restore`, since BeTheme content lives in postmeta that WordPress does not version.
- New `wp_delete_cache`: site-wide purge across WP Rocket, Super Cache, W3TC and LiteSpeed, with optional critical-CSS regeneration, object-cache flush and Yoast sitemap-cache clear. Cache purging was strictly per-post, so a bulk SEO update left the site serving stale pages.
- `wp_site_info` accepts `checkUpdates` (core, plugin and theme updates, plus a flag for an outdated Yoast, which silently means missing schema output). `wp_list_media` accepts a `mimeType` so PDFs are visible, and `wp_update_media` can regenerate thumbnails.
- New `gmail_get_message`: read the body of an emailed article draft or a client's corrections. The body was fetched and discarded before, leaving only a 200-character snippet. `gmail_find_attachments` accepts `requireAttachment: false`, so a message with no attachment is findable at all.
- `github_get_file` no longer refuses files over 1 MB. It reads through the blob API with a byte window (`maxBytes`, `offset`, `nextOffset`) that never splits a multibyte character, and refuses binaries explicitly. The tool could not read a 1.2 MB content bundle that `github_commit_files` was happy to edit.
- Write-audit lines now carry `date`, `revisionId` and `featuredMediaId`, so a scheduled post, a rollback or a featured-image change is identifiable in the log.

### Web, GEO and analysis
- **Fixed a wrong number:** CrUX reports Cumulative Layout Shift as an integer scaled by 100, so `pagespeed` was reporting a CLS of `5` where the real value was `0.05`. Every CLS field-data reading from that tool was wrong by two orders of magnitude.
- `pagespeed` returns origin-level real-user data (`fieldOrigin`) next to the page-level block, so a low-traffic page no longer reports `field: null` while the data sits unread in the same response. It also returns TTFB, which the API sent and the tool dropped, accepts `locale` so audit titles come back in the site's language, and groups failed audits by whichever categories were requested instead of only the SEO one.
- New `crux_snapshot`: the latest real-user record with the LCP sub-part breakdown (server response, resource discovery delay, transfer, render-blocking), a named dominant phase with concrete advice, the LCP resource type and the navigation-type mix. Nothing here could previously say *why* LCP was slow for real users.
- New `ai_search_sources`: Perplexity's search endpoint, up to 10 questions per call, ranking which domains get cited, where you place and which questions never surface you. Cheaper and more deterministic than generating an answer.
- New `wikipedia_pageviews`: resolves an entity through Wikidata to every language edition at once, then monthly views with year-on-year change and seasonal peaks. Free, no key.
- `migration_check` accepts `includeWayback`, recovering historical URLs from the Internet Archive that Search Console's 16-month window has forgotten. On a real property it found 124 URLs Search Console no longer knows about.
- `hreflang_check` reads annotations from the HTTP `Link:` header and from `xhtml:link` in sitemaps as well as from HTML, tagging each alternate with its source. A site annotated only through its sitemap was previously reported as having no hreflang at all.
- `page_audit` checks the favicon Google needs for the mobile result (reachable, square, at least 48x48, not a `data:` URI, crawlable by Googlebot and Googlebot-Image) plus manifest, apple-touch-icon, theme-color and feed links. Off in the crawl path so `site_crawl` costs nothing extra.
- `crux_history` returns the needs-improvement share alongside good and poor, and both CrUX tools accept `TABLET`.
- `brand_mentions` accepts `freshness`, `offset` (raising the reachable results from 20 to about 200) and `extraSnippets`; its description no longer advertises Brave's discontinued free tier.
- `knowledge_graph_check` accepts `types` and `ids` (the API rejects the `kg:` prefix it prints, so the tool strips it).
- `indexnow_submit` accepts up to 10000 URLs, matching the protocol, and names the current participants.
- `toolsetOf()` now classifies `canonical_host_check`, `crux_snapshot`, `wikipedia_pageviews` and `ai_search_sources`; they were falling through to `core` and ignoring `SEO_MCP_TOOLSETS`. `ai_search_sources` is excluded in hosted mode, like the other tools that spend the operator's paid quota.

### Google Analytics 4
- Reports no longer hide incomplete data. Every reporting tool now returns a `dataQuality` note when GA4 withheld rows for privacy thresholding, collapsed rows into `(other)`, sampled the data (with the sampling percentage) or returned nothing for a stated reason. Until now the response metadata was discarded, so a materially incomplete report looked identical to a complete one. Results also carry `currencyCode` and `timeZone`.
- Dimension filters accept a list of values (one filter matching 20 URLs instead of 20 filters) and an `or` mode; `ga_compare_periods` gained the raw `dimensionFilter` escape hatch and `metricFilters`, which `ga_batch_run_reports` also gained.
- `ga_run_realtime_report` accepts filters, ordering and minute ranges, and now sorts by the first metric by default; previously `limit` truncated an arbitrary slice of unordered rows.
- `ga_property_config` reads the attribution settings (model plus both lookback windows — the usual explanation for GA4 key-event counts disagreeing with Search Console or Ads) and the Google Signals state, which is what triggers the thresholding above. `accessBindings` and `bigQueryLinks` are available as opt-in sections, and audiences now include the clauses that define them.
- `ga_run_funnel_report` exposes `nextAction` (what users did after abandoning a step), trended funnels, filters, a row limit, and the breakdown limit that was hardcoded to 5.
- `ga_get_metadata` returns each metric's `type` (seconds, currency, standard) and deprecated names; `averageSessionDuration` could not be interpreted without it.
- `ga_run_report` accepts up to 4 named date ranges and `currencyCode`; pivot and batch reports accept an offset; the quota block reports every bucket the API returns, not just the two token buckets.

### Search Console
- Analysis tools no longer truncate silently. `gsc_opportunities`, `gsc_cannibalization`, `gsc_ctr_opportunities` and `gsc_question_queries` request the API's 25000-row maximum in one call; when the response comes back at that limit the result now carries `truncated: true` and a note telling you to shorten the period or add a filter, instead of quietly analysing part of the property.
- `gsc_index_coverage` keeps the inspection fields it used to drop: which sitemaps list each URL, its referring URLs (first five, with the real total), and rich-result issues with their severity rather than a bare list of type names. It also derives `orphan` (indexed, in no sitemap, nothing linking to it) and an orphan count, set only when the inspection came back complete, because Google omits both lists on partial results.
- `gsc_compare_periods` compares by `searchAppearance` and `date` as well, and accepts `dataState` and `aggregationType`.
- `gsc_site_snapshot` accepts `dataState`; with `all` the window ends yesterday instead of three days ago, so fresh not-yet-final data is visible. It also accepts `aggregationType`. With the default `final` the dates are unchanged.
- `gsc_rich_results_report` and `gsc_question_queries` accept `searchType`; they were locked to web results.
- `gsc_list_sitemaps` accepts `sitemapIndex`, listing the child sitemaps inside an index file with their own error and warning counts. On a Yoast site that is how you find which child file holds the problem.

### Added
- `canonical_host_check`: confirms http/https, www/bare and trailing-slash variants of a URL all end at one address, with the full redirect chain for each. Two variants both answering 200 splits ranking signals between what Google reads as two sites; it is a silent failure on Cloudflare Pages and after a WordPress migration, and nothing here tested for it.
- Search Console analysis tools accept `filters`: `gsc_site_snapshot`, `gsc_opportunities`, `gsc_cannibalization`, `gsc_ctr_opportunities` and `gsc_question_queries` can now be scoped to a language folder or a site section (`page contains /es/`, or a regex) instead of always covering the whole property. `gsc_opportunities` merges them with its existing `country` shortcut.
- `gsc_search_analytics` supports the `hour` dimension with `dataState: "hourly_all"` (up to the last 10 days by hour), to confirm within hours that a republished page is being picked up rather than waiting out the 2-3 day lag. The two must be used together, and the tool now says so instead of letting the API return a 400.
- `github_build_status`: whether a commit actually built and went live. Reads Actions check runs, the combined commit status and deployments with their latest state, optionally waiting until everything settles and tailing the log of a failed job. Hosts that deploy without reporting back to GitHub (Cloudflare Pages on this setup reports nothing) are covered by `verifyUrl`/`expectText`, which fetches the page and confirms the change is served. Closes the loop after `github_commit_files`: until now the server committed and went blind, so it could submit a URL to IndexNow or Search Console before the site had rebuilt.
- `wp_upload_media`: fetch an image by URL, convert and resize it on the server through the same sharp pipeline as `github_commit_image`, upload it into the WordPress media library with alt text, and optionally set it as a post's featured image. The image pipeline previously only reached GitHub, so `pagespeed` and `crux_history` could diagnose an oversized hero image on the WordPress site with no way to fix it.
- `wp_update_seo` now also writes the Open Graph and Twitter title/description/image overrides, Yoast's schema page/article type and the cornerstone flag; `wp_get_post` returns them. `social_preview_check` could report a bad sharing image that nothing here was able to change. Prefer `schemaPageType` over `wp_set_schema` for page type, since `wp_set_schema` adds a second JSON-LD block that can contradict Yoast's graph.
- `wp_builder_restore`: undo for `wp_builder_update`. Every builder write now snapshots the post's raw `mfn-page-items` first (last 3 kept) and a restore can roll back to any of them; restoring snapshots the current state too, so it is itself reversible. WordPress does not version postmeta, so before this a builder edit could not be undone by a revision restore. `wp_builder_check` lists the snapshots.

### Fixed
- `ai_citation_check` now calls Perplexity's Agent API (`POST /v1/agent`). The Sonar chat-completions endpoint it used is retired on 2026-09-27, which would have broken the tool outright. Web search is opt-in on the new API, so the request declares the `web_search` tool explicitly; in-text citations are reported ahead of the plain search results. `model` becomes `effort` (fast/low/medium).
- GA4 reports asked for no aggregation, so `totals` was always empty. `ga_run_report`, `ga_run_realtime_report`, `ga_batch_run_reports` and `ga_compare_periods` now send `metricAggregations: ["TOTAL"]`.
- `ga_compare_periods` summed every metric across dimension rows, which is meaningless for rates (`engagementRate`, `bounceRate`) and averages. It now uses the API's own per-period totals and, when the API returns none, reports a non-additive metric as `null` with a note instead of a wrong number.
- Search Console filters accepted `date` as a filter dimension, which the API rejects with HTTP 400. The filter schema is now limited to the five dimensions the API actually accepts.
- `crux_history` never sent `collectionPeriodCount`, so the API returned its default of 25 collection periods and any `weeks` above 25 was silently capped. It now requests the number asked for (up to 40) and also returns `poorShareSeries` alongside the good share.

### Changed
- `reviews_snapshot` no longer emits a ready-to-paste `AggregateRating` block and no longer suggests using Google Maps ratings as a schema source. Google prohibits aggregating ratings from other sites, and a business marking up reviews about itself makes the page ineligible for review stars; the tool now returns an explicit warning instead.

### Fixed
- **`github_commit_files` now refuses image bytes that travelled through the model.** More than 4 KB of base64 whose header or file extension says image is rejected, with a pointer to `github_commit_image` / `github_commit_attachment`, which fetch and convert on the server. This was the known issue recorded on 2026-09-14, when a client committed a ~67 KB WebP it had written the base64 for itself: the RIFF header was plausible, the file decoded without error, every pixel was noise. Text files, including SVG, are unaffected, and so are small icons.
- `page_audit` / `site_crawl` no longer count `alt=""` (decorative images) as missing alt text; only a missing attribute is reported, and `images.decorativeEmptyAlt` gives the count of intentionally empty ones (a site with decorative arches was reported as 328 missing).

## [0.9.0] - 2026-09-11

### Added
- Hosted mode: GitHub connection through a GitHub App (`SEO_MCP_GITHUB_APP_*`). Users install the app on the repositories they choose; the server verifies the installation against the signed-in GitHub user (OAuth code returned with the installation), stores only the installation id and mints one-hour installation tokens on demand. Connected users get the `github_*` toolset including `github_commit_files` and `github_commit_image` while the rest of their server stays read-only; *Disconnect* uninstalls the app. GitHub tools inside a hosted request never fall back to the operator's `GITHUB_TOKEN`.
- `ServerOptions.allowWrite` (write-tool prefixes that survive `readOnly`); write-audit lines carry `who` for hosted users; `google_auth_status` reports the scopes actually granted by the user.

## [0.8.0] - 2026-09-11

### Added
- Hosted mode (optional, `SEO_MCP_HOSTED_*` + `SEO_MCP_PUBLIC_URL`): a landing page (English/Chinese), *Sign in with Google*, and a dashboard where each user creates up to 10 personal bearer tokens for `/mcp`, plus privacy and terms pages. Users grant read-only Search Console and GA4 scopes; refresh tokens are AES-256-GCM encrypted in a `node:sqlite` database; a `seo_…` token runs the request inside that user's OAuth grant (`AsyncLocalStorage` scope around the request) on a read-only server limited to the `gsc`, `ga4`, `web`, `geo`, `analysis` toolsets, without the tools that spend paid third-party quotas. The operator's `MCP_AUTH_TOKEN` is unchanged.
- `ServerOptions.exclude` to leave named tools unregistered; `formatError` hint for revoked/expired Google grants (`invalid_grant`).
- Docker: `./data` volume at `/data` for the hosted database.

### Changed
- README architecture diagram, keywords, `package.json` description/keywords and the repository description now cover the Gmail integration and the image pipeline (the 0.7.0 release had left them out).

### Security
- `sharp` 0.34.5 → 0.35.x (GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c reported by Dependabot right after the 0.7.0 release).

## [0.7.0] - 2026-09-11

### Added
- Gmail attachment tools (optional, read-only OAuth via `npm run auth -- --gmail`): `gmail_find_attachments` lists messages and their attachments; `github_commit_attachment` takes one attachment, converts it on the server when it is an image (same options as `github_commit_image`) and commits it. A photo someone emailed reaches the repository without passing through any client machine.
- Write audit log: every write-tool call logs one JSON line to stderr (tool, outcome, duration, client user agent, identifiers such as post id, repo, branch, file paths; never content), visible with `docker logs`.

### Changed
- `docker-compose.yml` mounts the whole `secrets/` directory read-only at `/secrets` (service account, optional Gmail credentials) instead of the single file.

## [0.6.0] - 2026-09-11

### Added
- `github_commit_files`: per-file `edits` (in-place find/replace against the branch's current content, each find validated to match exactly once, so a 300 KB content bundle no longer has to be resent) and `encoding: base64` for binaries; files whose content already matches are skipped.
- `github_commit_image`: fetch an image from a URL, convert it on the server (webp by default), resize or cover-crop it (attention-based or centred), add variants such as a card thumbnail, and commit everything in one commit. With these two, a blog post with pictures can be published to a static site from a phone through MCP alone.

### Changed
- README (both languages): client setup for the Claude apps, OpenAI Codex, Cursor, VS Code, Gemini CLI and any other MCP client, with timeout notes and the ChatGPT OAuth limitation; tagline, keywords and repository description mention Codex/Cursor and the current tool count.
- README (both languages): "Works with any agent" section: compatibility table, Claude Agent SDK and OpenAI Agents SDK examples (DeepSeek through an OpenAI-compatible endpoint), third-party and local models with a read-only trimmed second instance, and the known limits (ChatGPT OAuth-only connectors, legacy SSE clients, Codex providers needing the Responses API).

### Fixed
- `page_audit` (and therefore `site_crawl` / `compare_pages`) reported "No JSON-LD structured data" on every page: script tags were stripped for the word count before the JSON-LD blocks were read. Extraction now runs first via the exported `extractJsonLdTypes()` (unit-tested).

## [0.5.1] - 2026-09-09

### Added
- `envValue()`: environment variables that are empty or whitespace-only count as unset everywhere. Docker's `env_file` passes `KEY=` through as an empty string, which previously satisfied `??` fallbacks; optional integrations now fall back correctly and an empty `MCP_PORT` / `MCP_AUTH_TOKEN` can no longer pick a random port or disable authentication.

### Changed
- `/healthz` returns only `{"ok":true}` to unauthenticated callers; version and credential source are included when the request carries the Bearer token.
- Deploy workflow decides "docs-only" against the previously pushed commit instead of `HEAD~1`, so multi-commit pushes deploy correctly; `deploy/vps-self-update.sh` prunes dangling images and build cache beyond 4 GB after a healthy deploy; the Nginx sample gains HSTS, a per-IP rate limit and an unauthenticated `/healthz` location.
- README lists the 21 WordPress tools by name; `.env.example` and both READMEs document `GOOGLE_CREDENTIALS_JSON`, `SEO_MCP_MAX_RESULT_CHARS` and the OAuth variables used by `npm run auth`.
- Dependencies: zod 4 (record schemas now declare their key type; tool schemas otherwise unchanged), Docker image on Node 26 (same runtime as development; LTS from 2026-10-28), GitHub Actions `checkout`/`setup-node` v7; CI tests on Node 26.

### Removed
- npm / MCP-registry publishing preparation (`server.json`, scoped package name); the package is marked `private` and is installed from the repository only.

### Fixed
- `npm test` now runs the unit tests (present since 0.5.0 but never wired into the script, so CI did not execute them).
- `package.json` `main` pointed to a non-existent `index.js`; it is `dist/index.js`.

### Security
- `social_preview_check`: the ICNS, JXL and HEIF parsers of `image-size` are disabled (GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq: unbounded loops on crafted files, no fixed release yet) because `og:image` bytes come from third-party hosts.

## [0.5.0] - 2026-09-09

### Added
- `dryRun` on every WordPress write tool and on `github_commit_files`: returns current values and the intended changes without writing.
- Unit tests (`node:test`) for the robots.txt parser, URL/path normalisation, date helpers, dotenv parser, schema audit and tool classification; CI workflow runs build, tests and the secret scan on every push and pull request, and `main` deploys only after they pass.
- Progress notifications on all long-running tools (index coverage, structured-data audit, E-E-A-T audit, llms.txt generation, hreflang, cross-site links, brand mentions, AI crawler access).
- Result size guard: oversized arrays are trimmed to `SEO_MCP_MAX_RESULT_CHARS` with a note on how to narrow the request.
- Dependabot for npm, GitHub Actions and Docker.

### Changed
- Tool results are compact JSON instead of pretty-printed (fewer tokens per call); repeated parameter descriptions shortened.
- `knowledge_graph_check` and `brand_mentions` belong to the `geo` toolset.

## [0.4.0] - 2026-09-09

### Added
- Search Console management: `gsc_delete_sitemap`, `gsc_add_site`, `gsc_delete_site`.
- GA4: `ga_run_pivot_report`, `ga_batch_run_reports`, `ga_run_funnel_report` (v1alpha), `ga_check_compatibility`, `ga_property_config` (read-only Admin API: streams, custom definitions, key events, audiences, Ads links, retention).
- Production Docker image with SSH client and PHP helpers, health check, `docker-compose.yml` with mounted secrets.
- Push-to-deploy: `.github/workflows/deploy.yml` triggers `deploy/vps-self-update.sh` on the server through a forced-command SSH key; `deploy/deploy-vps.sh` for manual updates.
- `scripts/sync-readme.mjs` keeps tool counts in the READMEs and `package.json` in sync (checked by `npm test`); dynamic tools badge.

### Changed
- Server version is read from `package.json`.

## [0.3.0] - 2026-09-09

### Added
- 72 tools across Search Console, GA4, page and site audits (`site_crawl`, `hreflang_check`, `compare_pages`, `social_preview_check`, `keyword_suggest`), GEO (`ai_crawler_access`, `llms_txt_*`, `structured_data_audit`, `schema_*`, `geo_page_score`, `eeat_audit`, `knowledge_graph_check`, `indexnow_submit`, `ai_citation_check`, `brand_mentions`), analysis (`migration_check`, `cross_site_links`, `content_refresh_candidates`, `crux_history`, `reviews_snapshot`), WordPress (posts, Yoast, page builder, media, terms, redirects, JSON-LD injection) and GitHub (read, search, atomic multi-file commits).
- Tool annotations, server instructions, `--read-only` mode, `--toolsets` filtering, `.env` auto-loading, smoke test with tool snapshot, secret-scan git hooks.
- stdio and stateless Streamable HTTP transports with Bearer auth.

[Unreleased]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.7...HEAD
[0.21.7]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.6...v0.21.7
[0.21.6]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.5...v0.21.6
[0.21.5]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.4...v0.21.5
[0.21.4]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.3...v0.21.4
[0.21.3]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.2...v0.21.3
[0.21.2]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.1...v0.21.2
[0.21.1]: https://github.com/Akxan/google-seo-mcp/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.5...v0.21.0
[0.20.5]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.4...v0.20.5
[0.20.4]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.3...v0.20.4
[0.20.3]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.2...v0.20.3
[0.20.2]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.1...v0.20.2
[0.20.1]: https://github.com/Akxan/google-seo-mcp/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.19.2...v0.20.0
[0.19.2]: https://github.com/Akxan/google-seo-mcp/compare/v0.19.1...v0.19.2
[0.19.1]: https://github.com/Akxan/google-seo-mcp/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/Akxan/google-seo-mcp/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/Akxan/google-seo-mcp/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Akxan/google-seo-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Akxan/google-seo-mcp/releases/tag/v0.3.0
