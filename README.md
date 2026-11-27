# TLA CIP — creator data layer slice

A small, runnable slice of the CIP creator data layer: a CSV → Instagram Business Discovery ingestion pipeline (against a hand-written fake client), a Prisma schema for creators, platform accounts and dated snapshots, and a tenant-safe Discover query with an API route and CSV export.

Plain TypeScript, Prisma, SQLite. **Synthetic data only.** Every handle in `data/` is invented and ends in `_synth`. The "token" is a placeholder string, and no code path talks to a real API.

| Data rule from the brief | How this slice keeps it |
|---|---|
| No third-party databases or paid vendors | None used. |
| No scrapers or hashtag harvesting | No HTTP code at all, apart from the fake Graph transport. Handles come in only through a controlled CSV. |
| Allowed sources only | `source` is one of `ig_business_discovery`, `youtube_data_api`, `csv_import` or `consented` (`src/domain.ts`). |
| Works without creator login | Business Discovery by handle, using TLA's own business token. |
| Missing stays missing | Every metric column is nullable. A missing `followers_count` is stored as `NULL`, returned as `null` and exported as an empty cell. Tests check all three. |
| Synthetic data only | Invented handles, synthetic profiles derived from a hash of the handle, `example.invalid` URLs. |

---

## Run it

Requires Node 20+ (tested on Node 24, Windows 11).

```bash
npm install
cp .env.example .env          # synthetic placeholder values
npm run setup                 # creates prisma/dev.db and generates the Prisma client
```

> If npm prints `allow-scripts` warnings about Prisma or esbuild install scripts, you can ignore them: `npm run setup` runs `prisma generate` itself.

### Ingestion in small runs (5, then 25)

```bash
npm run ingest -- --file data/sample-handles.csv --limit 5
npm run ingest -- --file data/sample-handles.csv --limit 25
npm run ingest -- --file data/sample-handles.csv --limit 25   # re-run: 30 skipped, 0 calls, 0 new rows
```

The first run rejects 8 invalid rows before any call is made (URL instead of handle, `..` in the handle, too long, market `NG`, missing handle, missing market, duplicate, bad topic). It saves 5 profiles and stops with `limit_reached: 25 handle(s) left for the next run`. The second run skips those 5, saves 21 profiles and records 4 as unavailable (2 not found, 2 personal accounts).

Each run ends with a summary:

```
=== Ingestion summary ===
rejected rows     8   (invalid CSV rows, no calls made)
valid rows        30
skipped           5 already observed today, 0 suppressed (deletion requests)
attempted         25
saved             21
unavailable       4   (not found / personal account; saved as status snapshots)
failed            0
not attempted     0
left for next run 0
last usage        13%
stopped because   completed
```

### Error scenarios

Add `--no-pause` to skip the real back-off waits during a demo.

```bash
npm run ingest -- --file data/scenario-token-expiry.csv --limit 5   # stops on code 190, token shown as [redacted]
npm run ingest -- --file data/scenario-rate-limit.csv  --limit 5   # stops on rate-limit response, reports usage 100%
npm run ingest -- --file data/scenario-network-down.csv --limit 5  # 3 retries per handle, then stops after 3 handles fail in a row
npm run ingest -- --file data/scenario-high-usage.csv --limit 5 --used 176   # pauses at 89%, stops at 90%
```

The fake client is in `src/ingest/instagram/fakeTransport.ts`. The handle prefix picks the behaviour: `notfound_`, `personal_`, `flaky_` (fails twice, then succeeds), `down_`, `ratelimit_`, `expired_`, `nofollowers_`. It reports `X-App-Usage` from a call budget (`--budget`, default 200). Each CLI run starts a fresh fixture, so usage starts at 0 unless you pass `--used`.

The command exits with 0 when a run completes or reaches its limit, 1 when it stops early (token, rate limit, usage, network) and 2 on bad input, so a scheduler can tell the cases apart.

### Discover API

```bash
npm run seed      # two synthetic orgs, each with a shortlist and private notes
npm run serve     # http://localhost:3000
```

```bash
curl -H "x-org-id: org_demo_a" "http://localhost:3000/api/discover?market=ZA&minFollowers=1000&topic=food&page=1&pageSize=10"
curl -H "x-org-id: org_demo_a" "http://localhost:3000/api/discover/export.csv?market=KE"
```

Filters: `market` (ZA or KE), `platform` (instagram or youtube), `minFollowers`, `maxFollowers`, `topic`, `page` and `pageSize` (at most 100). Org A's results include `A-only note…` and never `B-only note…`.

> `x-org-id` stands in for the session lookup the real app already does. In production the organisation must come from the authenticated session, never from a header the client controls.

### Deletion and retention

```bash
npm run delete-creator -- --handle capetown_coast_synth
npm run retention
```

---

## Tests

```bash
npm test          # 58 tests, about 25 s
npm run typecheck
```

Tests use a separate database (`prisma/test.db`). Each test file empties its tables first.

| File | What it proves |
|---|---|
| `csv.test.ts` | Each invalid row is rejected with its reason. Exactly the valid handles are called, and nothing from a rejected row. |
| `pipeline.test.ts` | Snapshots carry source, status and date. Unknown is `NULL`, not 0. Same-day re-runs add no rows and make no calls. A later day adds one snapshot per handle. Runs of 5 then 25 work. Retries back off exponentially and are capped. The run stops on network outage, token error, rate limit and high usage, and pauses on soft usage. Suppressed handles are never called. The token never appears in logs, run rows or the summary, even when the API error echoes it. |
| `tenant-boundary.test.ts` | Two orgs note the same creator. More than 200 Discover pages across market, topic, range and page-size combinations never show Org A any of B's data, and the reverse holds. The CSV export and the HTTP API hold the same boundary. A cannot write into B's shortlist. A structural test fails if any file other than `src/tenant/scoped.ts` (and the deletion job) queries the private tables. |
| `discover.test.ts` | Each filter works. A follower range excludes unknown counts and says so. Unknown counts sort last. Pages don't overlap. Bad filters are rejected. CSV cells neutralise formulas. |
| `deletion.test.ts` | Deletion removes the creator, snapshots, topics, run history and every org's notes, keeps no plain-text handle, and stops later re-imports. Retention purges expired snapshots and clears the current values. |

**How I know the tenant tests can fail:** I removed the `organisationId` filter from `notesForCreators` and re-ran the suite. 6 of the 12 boundary tests failed. Then I restored the filter.

---

## Layout

```
prisma/schema.prisma                 Part B, with the design rules at the top
src/ingest/csv.ts                    CSV parsing and validation (no calls)
src/ingest/instagram/client.ts       Business Discovery client: response -> LookupResult
src/ingest/instagram/fakeTransport.ts  the fixture
src/ingest/instagram/graphErrors.ts  error codes, including which ones are unverified
src/ingest/pipeline.ts               Part A: runs, retries, stop rules, summary
src/ingest/store.ts                  idempotent writes
src/deletion.ts                      deletion path, suppression, retention
src/tenant/scoped.ts                 the only reader and writer of private org data
src/discover/discover.ts             Part C: query, filters, CSV export
src/api.ts, src/server.ts            API route
src/secret.ts, src/logger.ts         token wrapper and redacting logger
```

## Design choices

**Snapshots, not overwrites.** Each observation is a `ProfileSnapshot` with `source`, `status`, `observedAt` and `retainUntil`. Its unique key is `(account, source, observedOn)`, so a same-day re-run updates one row, and history builds one row per day. `PlatformAccount.currentFollowers` copies the latest successful value so Discover can filter on an indexed column. It is written in the same transaction as the snapshot and cleared when retention removes that snapshot.

**Unavailable is data too.** "Not found" and "personal account" are saved as status snapshots with no metrics, so we don't call the API for them every run. They expire after 30 days, so the account is checked again.

**Network failures are not data.** They are retried (exponential back-off, 2 retries by default) and recorded on the run. No snapshot is written, so the next run tries again.

**Stop rules.** A token error stops the run at once, because retrying cannot fix it. A rate-limit response stops the run. Usage at or above 90% stops it, and usage at or above 75% adds a pause. Three handles failing in a row on the network means the network is down, so the run stops instead of using up the batch.

**The token.** `Secret` prints as `[redacted]` through `toString`, JSON and `util.inspect`. Every log line and stored error detail is also scrubbed, because real error bodies can echo request details. The fixture echoes the token on purpose to test this. A real transport would send the token in a header, never in the URL.

**Tenancy.** Public tables have no organisation column. Private tables (`Shortlist`, `ShortlistEntry`) always carry `organisationId`, and only `src/tenant/scoped.ts` reads them. That scope is built once from an org id, and callers can't pass a different id per query. Discover runs two queries: a public query that has no path to notes at all, then "my notes on these creators". Asking for another org's shortlist returns the same "not found" as a missing one. In Postgres I would add row-level security as a second layer.

**Deletion.** One transaction deletes the creator (cascading to accounts, snapshots, topics and every org's shortlist entries), deletes run items that mention the handle, and adds a SHA-256 suppression entry so a later CSV can't bring the creator back. The audit row keeps counts and the hash only. One trade-off: a hash of a public handle can be matched by anyone who guesses the handle. It is a suppression list, not anonymisation.

**Unverified error codes.** Code 190 and the rate-limit family (4, 17, 32, 613, 80002) are documented Graph API codes. I have not verified the codes that separate "not found" from "personal account". Business Discovery may return the same error for both. The fixture keeps them apart because the brief asks for both, and `graphErrors.ts` says so. The first task with real access is to record live responses from test accounts.

---

## Part D — Written note

### 1. Where the first 5,000 ZA/KE handles come from

Business Discovery and the YouTube Data API both look up a handle we already have. Neither one finds new handles. So supply is a sourcing problem, not an API problem, and every handle must arrive through a controlled CSV or a consented form, with its provenance recorded in `Creator.firstSource`.

| Source | Allowed because | Assumed yield (to confirm with TLA) |
|---|---|---|
| TLA's own roster and past campaigns | TLA's own records of creators it has worked with | 800 – 1,500 |
| A "join the TLA creator network" form | Consented: the creator submits their own handle, market and topics | 1,000 – 2,000 over 2–3 months |
| Client brands' existing creator lists | Controlled CSV, provenance recorded per file | 500 – 1,000 |
| Talent managers and agencies in Johannesburg, Cape Town and Nairobi sharing rosters | Controlled CSV, shared with their creators' agreement | 500 – 1,500 |
| TLA strategists adding creators they know | Controlled CSV, needs a rule (see below) | 300 – 800 |

The total is roughly 3,100 – 6,800. **5,000 is realistic in about 2–3 months, not in week one.** The strategist row needs a policy decision. A person typing in a handle they know is not scraping, but it shouldn't turn into manual harvesting. I would cap it, record who added each handle and why, and review it monthly.

Not every handle resolves. Personal accounts and dead handles fail Business Discovery. If 25% fail, we need about **6,700 submitted Instagram handles to get 5,000 usable profiles**.

**Arithmetic at about 200 calls/hour (Instagram):**

- One call per handle. Profile fields come in one Business Discovery request.
- Plan for 75% of the limit (150 calls/hour). The rest stays free for live lookups in the product and for retries. The pipeline's soft limit is set to this.
- **Initial load:** 6,700 calls ÷ 150/hour ≈ **45 hours**, so about 2 days running around the clock, or about 4 days in 12-hour windows. At the full 200/hour it is about 34 hours. Retries add roughly 5%.
- **Weekly refresh** of 5,000 profiles: 5,000 ÷ 168 hours ≈ **30 calls/hour, 15% of the budget**. That is easy.
- **Daily refresh** of all 5,000 would need about 208 calls/hour, which is above the limit, so it can't be done. Instead: weekly for the base, daily only for creators on an active shortlist or campaign (say 300, about 13 calls/hour).
- **We don't multiply tokens** to multiply throughput. It risks breaching platform terms.
- **YouTube** is not the constraint. `channels.list` with `forHandle` costs 1 quota unit, and the default quota is 10,000 units/day, so 5,000 handles fit in one day. Avoid `search.list`: it costs 100 units per call and drifts toward discovery-by-search.

### 2. Top five risks

1. **Platform terms (legal).** The Meta Platform Terms and the YouTube API Services policies limit how API data may be stored and used. YouTube limits how long unauthorised data may be kept without a refresh, and Business Discovery needs Meta app review for our exact use case. A persistent creator database is the kind of use these terms look at closely. *Handling:* legal review before scaling past the pilot. Retention is set per source in code (`retentionDays`: YouTube 30 days, Instagram 90 days pending review). Refresh comes before expiry. App review is described honestly. We never resell raw data.
2. **Privacy law (legal).** POPIA (South Africa) and Kenya's Data Protection Act 2019 cover public profile data too. We need a lawful basis (a documented legitimate-interest assessment), a public privacy notice, working data-subject rights, likely registration with Kenya's ODPC, and a basis for cross-border transfer if the database is hosted outside ZA/KE. *Handling:* a data protection impact assessment before the pilot. The deletion path and suppression list are built. Data is minimised to profile fields. We never infer sensitive traits from bios. A public "remove me" form feeds `processDeletionRequest`.
3. **Handle supply is slower than planned (data/business).** See section 1. Everything depends on CSV and consent, and response rates are guesses. *Handling:* measure weekly (submitted, resolved, failed by reason). Start the creator form and agency partnerships in week one, because they have the longest lead time. Report coverage honestly in the product.
4. **Coverage and quality bias (data).** Business Discovery only sees business and creator accounts. Personal accounts are invisible, and "not found" and "personal" may look the same. Follower counts say nothing about audience location, authenticity or engagement quality, and we can't get those without creator login. The market label comes from whoever filled in the CSV. *Handling:* show missing as missing and show source and date on every number (built). Record market provenance. Verify error codes with real test accounts. Leave audience data to claim-your-profile instead of estimating it.
5. **API operations (technical).** Long-lived tokens expire and are revoked when a password changes. A single token is a single point of failure. Limits, fields and error codes change between Graph API versions. *Handling:* stop on token error with a clear message (built), plus alerts and a token expiry date check. Keep the token in a secret manager. Pin the Graph API version and test against recorded responses. Make the scheduled worker safe to re-run (built).

Tenant leakage would be on this list, but the slice addresses it directly: a scoped repository, a structural test, and leak tests across Discover, export and the API. In production I would add Postgres row-level security and `no-store` caching on Vercel (already set on responses), so a CDN can't serve one org's response to another.

### 3. Estimate to a pilot-ready feature

"Pilot-ready" here means: running in the existing Next.js/Postgres app on real tokens for a few hundred to 5,000 handles, with staff CSV import, Discover wired into the UI, export, scheduled refresh, deletion intake and monitoring.

| | Engineering time | Assumptions |
|---|---|---|
| **Low** | **3 weeks** | The existing app already has organisations, auth and a Discover page to wire into. Meta app review is already approved. Instagram only, YouTube deferred. Legal review needs no design changes. One engineer full-time. |
| **Likely** | **6 weeks** | Includes porting to Postgres migrations, a real transport plus live error-code verification, a job queue or cron worker, a staff import screen, the YouTube client, one round of app-review feedback, and changes from legal review (privacy notice, removal form). |
| **High** | **10–12 weeks** | App review is rejected once or twice (each round can take weeks). Legal asks for a consent-first flow for some fields. The existing schema conflicts and needs data migration. Vercel function limits push the worker onto a separate host. |

Meta app review and legal sign-off are calendar time outside engineering, so the elapsed time can be longer than the engineering time. I would start both in week one.

### 4. What I cut, and why

- **YouTube client.** The schema and `source` values support it, and it is the same pattern. Instagram has the harder error cases, so the time went there.
- **Media-level metrics and engagement rate.** These need extra fields, and engagement from public counts is noisy. Profile fields first.
- **Topic inference from bios.** Inferring topics risks inventing values. Topics come only from TLA's CSV or from the creator.
- **A UI.** An API route was enough to prove the query and the boundary. The real app already has pages.
- **A queue or worker.** The CLI runs are already safe to re-run and resumable. Production would add a jobs table plus cron.
- **Real auth and Postgres RLS.** The `x-org-id` header stands in for the session. RLS needs Postgres.
- **Linking one person's Instagram and YouTube accounts.** This needs human matching or creator consent. Automatic matching would be guessing.
- **Claim-your-profile and audience demographics.** These need creator login, which the brief puts in step two.

---

## How I used AI tools

> ✏️ **Candidate: please rewrite this section in your own words before you submit, and keep it accurate.**

I used Claude Code (Anthropic's coding assistant) to help build this slice. It drafted the code, tests and the first draft of this note from my instructions, and ran the tests and demo commands.

What I checked myself:

- [ ] Read through the schema, pipeline and tenant code and can explain each decision
- [ ] Ran `npm install`, `npm run setup`, the ingest runs and `npm test` on my own machine
- [ ] Checked the Part D numbers (arithmetic, yield assumptions, estimates) and adjusted them to my own judgement
- [ ] Checked the legal and platform statements against current Meta, YouTube, POPIA and Kenya DPA sources
- [ ] _(add anything else you changed or verified)_

Also checked during the build: planting a tenant leak makes the boundary tests fail (6 of 12), and the synthetic token string does not appear in the dev database after a token-error run.
