# Detailed design

Status: approved baseline, updated 2026-12-29. [SQL](contracts/schema.sql), [OpenAPI](contracts/openapi.json) and [the disabled pilot example](contracts/pilot.example.json) are design contracts, not deployed services. The implementation must prove the runtime behavior described here. The [implementation plan](implementation-plan.md) defines the MVP subset and acceptance evidence.

## Configuration and comparison identity

The owner CLI validates a configuration, calculates the grid and request count, displays estimated cost, then imports an immutable revision. A separate activation step selects that revision in `schedules`. Reject unknown options, invalid coordinates, an empty identity, duplicate keywords and a count exceeding the approved budget. Business IDs are application slugs, not Google Business Profile resource numbers.

Supported initial inputs are grid sizes 3, 5, 7 or 9; spacing 100-2,000 metres; 1-10 nonempty keywords of at most 100 characters; valid exclusions; one exact Place ID or decimal-string CID; language, zoom, device and search options. The pilot cap is **245 jobs per business scan**, so many otherwise valid grid/keyword combinations require a scope review. Normalize Unicode/whitespace consistently, preserve keyword case and meaning, and encode provider-specific percent/plus handling in the adapter. The example's reference CID is informational; the configured match identity is its Place ID. Never silently switch identity or use fuzzy business-name matching.

Generate points once during import, not during every invocation. For row/column offsets from the centre, convert north/east metres to a great-circle destination using a maintained geodesic implementation or tested spherical destination formula with Earth radius 6,371,008.8 m. Row zero is north, column zero west; point index is `row * size + column`. Persist coordinates rounded to seven decimal places, row/column and exclusions. A 7 by 7 grid at 750 m spans 4,500 m along each side; its corner distance is greater than its half-side distance. Reject centres beyond the supported latitude range and normalize longitude at the date line. Test distances and orientation independently.

Store a comparison `series_key` for each keyword as a standard SHA-256 digest of canonical measurement settings: exact target identity, normalized keyword, ordered persisted points, provider and endpoint mode, language, device/OS, zoom, depth, `search_this_area`, `search_places`, parser/scoring version and local sampling schedule. Use the established hash library; this is a stable identifier. A changed display name or revision number alone does not change the series. A changed measurement setting does. Adding another keyword may preserve existing keywords' series keys. Historical results always reference their original revision.

## Data model and transactions

| Table | Purpose and invariant |
| --- | --- |
| `businesses`, `configs` | Business identity and immutable reviewed revisions, with source commit provenance |
| `keywords`, `grid_points` | Persisted measurement definitions; keywords have comparison series keys |
| `schedules` | Active revision, next local slot and next UTC due time per business |
| `monthly_budgets` | Approved account/application admission ceiling in integer micro-USD |
| `spending_phases` | Cumulative $1 development reservation ceiling; production disabled until release, then subject to the monthly application ceiling |
| `scans` | One business/local Wednesday slot, planned count, permanent reservation and completion state |
| `jobs` | One scan/keyword/point; claim, paid intent and minimal result in the same row |
| `scan_summaries` | Small, rebuildable per-keyword counts for historical charts |
| `operational_control` | Durable pause independent of deployment configuration |
| `audit_events` | Bounded configuration, scheduling, recovery and operational events; no raw responses or secrets |

`UNIQUE(business_id, schedule_slot)` suppresses repeated cron delivery even if the active configuration changes during the week. Composite foreign keys prevent a job from using another business's keyword or grid. The SQL budget trigger rejects a new scan when its reservation plus existing monthly reservations exceeds the approved cap. SQL CHECK constraints preserve the distinction between measured absence and unknown data, and a trigger prevents a started paid attempt from returning to a dispatchable state.

The initial schema is deliberately a reference, not a complete migration tool. Promotion adds versioned migrations and the query layer. D1 supports atomic `batch()` statements; use that for related writes, not network-spanning transactions or assumed interactive `BEGIN` sessions. Run foreign-key and integrity checks locally and against a real staging D1 database. Parameterize all queries. Bound parameters and query results according to [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

Creating a scan is one transaction: verify the active revision and global controls, insert the scan/reservation, create jobs using an `INSERT ... SELECT` over that revision's keyword/grid rows, then advance the schedule. Deterministic job IDs derive from scan, keyword and point. Creating 245 jobs through an SQL cross join avoids a giant parameter list or 245 JavaScript calls. A duplicate scan insert aborts the whole transaction; read the existing scan and advance a stale schedule without issuing another reservation. A budget failure leaves an audited blocked scheduling event and no jobs; the dashboard explains why the scan was not admitted.

Reservations are never refunded automatically, even for cancelled, unknown or failed work. `reserved_microusd = expected_jobs * unit_reservation_microusd`. The pilot reserves 2,500 micro-USD per job against a 5,000,000 monthly ceiling. The budget month is the planned local schedule date's month, fixed for the entire scan, including work that crosses UTC midnight or a month boundary. Create its budget row from the approved policy with insert-if-absent; never silently raise an existing cap. Actual provider charge time/cost is recorded separately and may fall in another invoice month. Keep closed scan accounting and unresolved evidence when deleting old detailed results. Do not delete current-month reservations to regain spending capacity.

## Scheduler and delivery protocol

The development phase also has a cumulative 1,000,000 micro-USD reservation ceiling across every month, calibration ID and deployment. `scans.spend_phase` is immutable and the phase-budget trigger runs in the same admission transaction as the monthly guard. Synthetic staging uses a separate database and consumes no real-money allowance. Never delete development reservation tombstones or reset the phase ledger to obtain more spending capacity. The protected release step enables production only after the launch gates pass; its application ceiling stays $5/month. The owner's provider limit is $1 during development and $20/month after release, independently of the stricter application ledger. Verify provider reset semantics without treating a daily control as a monthly control. No early uplift or automatic top-up is permitted.

Use `*/15 * * * *` for the UTC dispatch Cron Trigger. A separate `45 * * * *` trigger runs only bounded hourly retention and alert evaluation; it never plans or publishes work. Route by the exact trigger expression so delayed invocations still select the right branch. Convert the next Wednesday 12:00 in `Pacific/Auckland` to UTC with a timezone-aware library. Persist both the local date slot, such as `2027-01-06`, and its UTC due time. In summer local noon is Tuesday 23:00 UTC; in winter it is Wednesday 00:00 UTC. Test both DST boundaries. Never use an unchanging UTC offset or the invocation's current date as the idempotency key.

Every tick performs bounded work: update the dispatcher heartbeat, inspect at most one due business, recover a small page of expired leases, publish at most 25 eligible job IDs, and finalize at most one terminal scan. Further work continues on later ticks. Use indexed cursors and rotate eligible businesses so one cannot starve the others. At pilot volume this spreads a scan over roughly 2.5 hours. Tune only after deployed measurements establish headroom.

Unpaid lease recovery selects at most 25 expired claims in lease/ID order. An insert-only `claim_recovered` audit and the matching reset to pending share one atomic D1 batch. The audit retains the original claim token, expired lease and actual recovery time; a conflicting audit aborts the batch. Paid intents instead become unknown with their original evidence intact. Recovery never refunds reservations or permits a second paid attempt. The dispatcher heartbeat precedes maintenance and cannot prove recovery happened.

Start late within 24 hours of the intended slot, but keep a fixed deadline of scheduled time plus 24 hours. A very late start may therefore be partial. Beyond that window, audit `missed_schedule`, advance to the next future Wednesday and do not backfill automatically. On first activation, initialize to the next future slot. Pause/resume does not create a backlog of historic paid scans. A UTC month boundary does not cancel an admitted scan: all its jobs retain the planned local month's reservation, while actual charge timestamps support provider billing reconciliation.

The publisher reads `pending` jobs with no recent enqueue timestamp, sends `{version: 2, jobId, scanId, publicationId}` using the existing publication audit ID, and updates `last_enqueued_at` only if the job is still pending. Send failure leaves it eligible for repair. A crash between send and timestamp update can duplicate a message; consumer state protects provider spending. A successful enqueue is not proof of eventual delivery. Pending jobs with timestamps older than one hour are eligible for bounded repair before the scan deadline. Record repair publications in the audit ledger; cap them at three per job and at the daily operation envelope. Duplicate concurrent publishers count toward that envelope. Repeated failure becomes an operator-visible dispatch issue, never an unbounded replay loop.

Legacy version-1 hints remain consumable for ordinary jobs. For a staging job armed for the [lost-hint recovery probe](../../scripts/gates/README.md#remaining-lost-hint-probe), the claim statement atomically rejects the selected original publication and unattributed legacy hints. Only a later genuinely published ID at least one hour after the original can take the ordinary claim path. Suppression remains in force after the probe deadline and terminal completion; no timestamp or paid-attempt reset is permitted.

Messages are under 1 KB and contain no coordinates, keywords or credentials. Configure batch size 1, maximum concurrency 2 and at most three delivery retries with bounded backoff. Retry delivery for D1 availability failures before dispatch; do not retry an uncertain paid request. No separate dead-letter queue is required initially because D1 retains failed/pending work. Free Queues expire deliveries after 24 hours. By the scan deadline, undispatched work is cancelled and started-but-unresolved work is unknown, even if the Queue is empty.

## Consumer state machine and paid-request boundary

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> claimed: conditional lease
    claimed --> pending: lease expired before paid intent
    claimed --> request_started: durable intent committed
    request_started --> succeeded: valid ranked or not_found result
    request_started --> failed: definitive response error
    request_started --> unknown: timeout or missing durable result
    pending --> cancelled: paused past deadline or missed window
    claimed --> cancelled: stopped before paid intent
    unknown --> succeeded: operator verified existing result
```

1. Validate message version and lookup the job. Unknown IDs are acknowledged and audited without provider work. Terminal jobs are acknowledged. A `request_started` job is never sent again; wait for its completion or stale-intent reconciliation.
2. Atomically claim a pending job using `UPDATE ... WHERE state='pending' RETURNING ...`, with a fresh random claim token and a 60-second lease. Only one contender can claim it. A stale claimant can never transition using an obsolete token.
3. Load the bounded immutable input and check `SCANS_ENABLED`, D1 pause, business enablement, deadline, the scan's held reservation and daily allowance. Check persistence health before spending. Fail closed on missing controls or database errors. A pause can leave up to the two already-started requests in flight.
4. In one conditional statement/transaction, set `request_started`, `paid_attempts=1`, `started_at` and a two-minute reconciliation deadline. Require the same claim token, an unexpired lease and still-valid controls. Enforce the daily 245-attempt cap atomically by counting indexed `started_at` rows in the current UTC day in the same write transaction. Only dispatch if the committed update returned that job. An ambiguous D1 commit acknowledgement must not cause a send.
5. Send one provider request, with redirects disabled and a 20-second application deadline. An abort stops local waiting, not remote processing. No automatic HTTP retry middleware is allowed on this call.
6. Persist the result, provider task ID, reported cost and terminal state using the same claim token. Retrying this database write while the result is still in memory is safe. A late valid result may replace an `unknown` state for the same paid attempt, but must never create another attempt or overwrite a conflicting completed result.
7. Acknowledge only after the durable outcome exists. If the Worker crashes, redelivery reads the ledger and the scheduled reconciler eventually marks stale `request_started` work `unknown`. It does not reset that work to pending.

This is **at most one automatic paid submission intent per job**, not exactly-once remote execution. A crash after committing intent but before sending may lose a measurement without a charge. A crash after sending may lose both the response and knowledge of its charge. Conservative `unknown` status covers both. There is no transaction spanning D1 and DataForSEO, and a provider `tag` is not an idempotency guarantee.

Operator reconciliation may attach a verified already-completed result, record a known failed outcome, or leave the job unknown. Do not implement a generic retry endpoint that resets state. The owner CLI's calibration operation accepts an explicit approval ID, one keyword and at most three points, creates a separate immutable configuration with those points and a distinct `manual:<approval-id>` slot, reserves the same monthly/daily budget, and uses the ordinary job consumer. Repeating the approval ID is idempotent. Calibration results have their own series and never enter full-grid weekly comparisons. A replacement scan likewise needs a new reviewed approval, never a reset of old jobs. Restoring D1 requires a recovery barrier over affected slots before consumers resume, as specified in [operations](operations.md).

## Provider adapter and result quality

Production collection uses `POST https://api.dataforseo.com/v3/serp/google/maps/live/advanced` with server-side HTTP Basic authentication and exactly one task. Off-production external schema integration uses only the corresponding pinned free sandbox host with one synthetic task; it never accepts a production credential in the integration runner, stores sample results or contributes to the ranking ledger. See the [non-production integration runbook](operations.md#non-production-provider-integration). Production task contract:

```json
[
  {
    "keyword": "dumplings",
    "location_coordinate": "-36.9088077,174.7559719,17z",
    "language_code": "en",
    "device": "desktop",
    "os": "windows",
    "depth": 100,
    "search_this_area": true,
    "search_places": false,
    "tag": "tallyman:job-id:attempt-id"
  }
]
```

Depth 100 costs one base unit, like depth 20, and helps obtain 20 organic results after advertisements are excluded. `search_places` defaults differently at the provider and can override local intent, so pin it to false. Do not request pixel rectangles or depth above 100. Cap the decompressed response at 1 MiB, checking streamed bytes before full JSON parsing; do not trust `Content-Length` alone. Oversize, malformed or timed-out responses are missing measurements with a potentially consumed reservation. Prove this parser and authentication fit actual Free CPU before activation.

Require HTTP success, top-level `status_code=20000`, no task errors, exactly the expected task and valid per-task success. Validate echoed request settings when provided. Organic records are `type='maps_search'`; exclude `maps_paid_item`. Use the provider's `rank_group`, not `rank_absolute`, and do not renumber results after filtering. Validate unique positive ranks and exact target identity. CIDs exceed JavaScript's safe integer range: use lossless parsing for numeric CID tokens if CID matching is enabled, otherwise reject unsafe numeric CID input. Keep them as decimal strings throughout storage, fixtures and APIs.

| Evidence | Persisted measurement |
| --- | --- |
| Exact target with a valid organic `rank_group` 1-20 | `succeeded`, `outcome=ranked`, exact rank |
| Exact target with valid rank greater than 20 | `succeeded`, `outcome=not_found`, null rank, derived score 21 |
| Target absent and unique organic ranks 1 through 20 all present | `succeeded`, `outcome=not_found`, null rank, derived score 21 |
| Target absent with fewer than 20 trustworthy organic positions | `failed`, `error_code=insufficient_depth`, null rank and score |
| Conflicting target identity, malformed ranks/schema, incomplete response | Missing measurement, never rank 21 |
| Timeout, lost response or dispatch acceptance uncertain | `unknown`, null rank and score; reservation held |

`not_found` means not observed within the scored top 20, not that the business does not exist. Sparse searches without complete evidence remain missing conservatively. Store observed time, provider task ID/cost, parser version via the configuration, error category and minimal quality metadata in bounded audit details. Discard competitor names, reviews, photos, telephone numbers and raw payloads.

Credential/payment/cost-limit errors pause collection. Rate/concurrency errors are visible failed observations in the initial Live implementation, with no automatic new paid submission after intent. Set provider-side daily endpoint/API cost and duplicate limits. Compare actual returned cost with the approved per-job reservation; unexpected cost pauses further admission. The ledger limits planned application spend, but cannot guarantee a vendor invoice cap if prices change or other clients share the credentials.

Standard is a future adapter, not an automatic fallback. It requires accepted task IDs to be persisted, free polling/retrieval by ID and reconciliation of ambiguous submissions. `tasks_ready` is only a short-lived listing, not a durable archive. Do not assume Standard retrieval can recover lost Live responses without provider evidence.

## Read API, metrics and user interface

Production UI and API share `tallyman.niobium.co.nz`. The MVP implements businesses, keywords, scan listing, one-keyword grid and status. Comparisons, trends and CSV are a post-MVP ticket; the full OpenAPI document describes the approved eventual contract. Unimplemented routes return an honest JSON 404 and have no visible UI controls. Keep persistence compatible with the later features. Advisory HTTP API p95 is 5 seconds; latency alone is not a release blocker, but CPU-limit failures, correctness and privacy still are.

[OpenAPI](contracts/openapi.json) specifies the routes and response shapes. All routes are read-only under `/api/v1`, Access protected, same-origin and `Cache-Control: private, no-store`. No route invokes the provider. History uses keyset pagination, limit 20 by default and at most 50. Grid/export requests are one scan and one keyword, at most 81 configured points. Trend requests cover at most 13 months and use compact summaries. Invalid scope is 404, invalid input 422, incompatible/incomplete comparison 409, unavailable data service 503. Unknown API paths return JSON errors, never SPA HTML.

Finalization uses a conditional transaction after all jobs are terminal, aggregating results per keyword and updating the scan. It is idempotent. A scan is complete only if every planned job has a valid measured outcome; any error, cancellation or unknown makes it partial. An entirely cancelled scan stays cancelled. Summaries are rebuildable from jobs and cannot create provider requests. If a late result or operator reconciliation changes a terminal job, update the job, rebuild affected summaries, recalculate scan completeness and update `finished_at` in one atomic batch. Preserve original observation timestamps and record the reconciliation time in the audit ledger. Replaying that reconciliation must not double-count results.

For a keyword with `M` measured points out of `N` expected:

- Score is rank 1-20 or 21 for valid top-20 absence. Mean score is sum of scores divided by M; return null when M is zero.
- Top-3 and top-10 coverage are their measured counts divided by M. Always display `M/N` and label partial summaries as observed-only; otherwise failures could look like improvements.
- Official before/after comparison requires complete keyword grids, the same business and matching series keys. Another keyword may be partial without invalidating these two complete grids. Improvement is `beforeScore - afterScore`, so positive is better. A score-21 difference is censored top-20 change, not an exact movement beyond rank 20.
- Historical charts leave a gap for incomplete/missed scans rather than connecting them as if they were complete. Original observation timestamps remain available in drill-down and export.

The dashboard defaults to the latest complete scan while showing a separate current-run banner. Controls are business, keyword, date and optional comparison date. The grid has numeric labels and status symbols, a clear legend, north/spacing indicators, keyboard focus and an equivalent data table. Green/amber/red rank bands supplement text; missing points are distinctly marked, not coloured as rank 21. Display scan interval, provider/source, last success and freshness. Never label synthetic staging fixtures as real rankings.

CSV includes business, keyword, scan/config/series IDs, planned and observed timestamps, latitude/longitude, state, outcome, rank, derived score and quality category. Escape separators/quotes/newlines, neutralize formula-leading cells and set a download filename without private internal paths. No raw provider payload is exported. Browser state uses URL query parameters for business/date selection, not local persistent copies of private result sets. No service-worker offline cache is enabled initially.

## Authentication, limits and retention

The initial Access policy allows exactly the one privately supplied login. Account identity, account ID, zone ID and login membership are protected GitHub environment secrets, never public configuration. Terms, pilot settings, 13-month retention and alert ownership are confirmed; independent backups are not required. CI/CD reconciles the same-origin custom domain and Access policy before serving private data.

The JSON error contract applies to requests that reach the Worker. Access may instead redirect an unauthenticated or expired browser session to its login page. The browser API client checks response content type and redirect/login state, presents a sign-in action and resumes the read after authentication; it must not misreport login HTML as corrupt ranking data. No automatic scan action follows reauthentication.

Access protects the entire hostname and assets. The Worker verifies the JWT using an established library and fixed issuer/audience; never use caller-supplied discovery URLs, trust an email header alone or depend on `ctx.access` behind Static Assets. Fail closed on signing-key errors. Protect every alternate host, disable unneeded previews, use a restrictive CSP, and serve scripts/dependencies from built local assets. If OSM tiles are enabled, allow only that selected tile source and use a Referer policy compatible with its terms. CORS remains same-origin; no broad credentialed origins.

Reads and collection share an account quota. Bound responses and query cost, monitor D1 metadata, and maintain an operational pause when usage crosses [cost-model thresholds](cost-model.md). Indexed `started_at` counting enforces the pilot's daily paid-attempt ceiling; publication/delivery audit counts bound retry work. Telemetry is not an instantaneous billing counter, so reserved margins and provider-side limits remain necessary. Add indexes only where query plans justify their write cost.

Retain detailed results for 13 months, deleting at most 25 old terminal job rows and 25 expired summaries per operations invocation. Delete a summary only after its eligible job detail is gone; keep configuration referenced by retained scans. Known-ephemeral audit cleanup remains separately bounded at 100 rows. Retain compact scan/reservation/slot tombstones and unresolved paid evidence, with a reviewed eventual deletion policy. Compact verbose terminal audit events after 90 days, including Queue publication/delivery and unpaid claim-recovery detail; preserve evidence for pending, claimed, started or unknown jobs. Keep configuration and administrative recovery records for at least the result-retention window; routine ephemeral cleanup does not remove them. A privacy deletion requires scoped removal from results, summaries, exports and eventually expiring backups. Never purge unknown paid intent as routine space reclamation. Raw provider results are not retained at all.

## Source references

Official material checked 2026-12-29:

- [Live Advanced request/response](https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/), [Google Maps pricing](https://dataforseo.com/pricing/serp/google-maps-serp-api), [errors](https://docs.dataforseo.com/v3/appendix/errors/), [SERP ID reconciliation](https://docs.dataforseo.com/v3/serp/id_list/).
- [Standard task submission](https://docs.dataforseo.com/v3/serp/google/maps/task_post/), [result retrieval](https://docs.dataforseo.com/v3/serp/google/maps/task_get/advanced/), [ready tasks](https://docs.dataforseo.com/v3/serp/google/maps/tasks_ready/).
- [D1 batching](https://developers.cloudflare.com/d1/worker-api/d1-database/), [Queue retries](https://developers.cloudflare.com/queues/configuration/batching-retries/), [Worker Access and Static Assets limitation](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
- [OSM tile policy](https://operations.osmfoundation.org/policies/tiles/), [attribution](https://www.openstreetmap.org/copyright), [DataForSEO terms](https://dataforseo.com/terms-of-service), [Google Maps terms](https://www.google.com/help/terms_maps/).
