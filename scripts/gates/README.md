# Private deployed Free gate

This prepares #11; it does not establish a deployed pass or close the issue. Run `node --test tests/gates/*.test.mjs`. Fixtures explicitly use `origin: synthetic_test` and cannot pass deployed provenance. The canonical closed schema is `contract.mjs`; `evidence.schema.json` is its tested export.

Keep all evidence outside this public checkout, directories mode 0700 and files mode 0600. Never publish raw logs, identities, account metadata or private reports. The CLI rejects repository paths, permissive files, unknown/missing metrics and altered proofs.

## First protected staging readiness readback

After the current main revision has a **completed successful protected Release** in both environments, manually dispatch [Staging operations readiness](../../.github/workflows/staging-readiness.yml) on main. No inputs, alternate scripts, production target, schedule or PR execution are offered. The job uses the existing staging environment and exact custom main branch rule, checks current-main/workflow identity before credential injection and again at the beginning and end of the read-only operation, and shares the `tallyman-cloudflare` non-cancelling concurrency group with release and infrastructure jobs.

The fixed command `node scripts/gates/readiness.mjs readiness` runs only in that trusted workflow. It uses the existing protected staging `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TALLYMAN_ACCESS_EMAILS` and exact staging Access token ID/secret; the workflow's standard GitHub token has contents/actions read only. No provider credential, new permission, production call, write-capable script invocation, fixture or scanning input is allowed. D1's query endpoint uses HTTP POST for fixed SELECTs only; Queue and Worker metadata are read only. Optional existing-token Queue Analytics is a fixed read query and denial remains unknown. No private file, report or artifact is written or uploaded, and no credential value, account/resource ID, HTTP response, raw log, SQL or private row is printed.

The result checks the actual staging Worker/Queue/D1 and exact Access policies and manifest isolation, the sole active paused deployed version from the trusted current main, the matching original passed private D1 release journal and corresponding successful canonical Release run with all three exact artifact/receipt metadata entries still available. It verifies current migration/object/index inventory and both collection controls, disabled production spending, zero enabled businesses, schedules and unfinished work in staging. The authenticated status check requires the same current version, schema and paused state. Missing Queue `delivery_paused` metadata is explicitly `unknown`, not false or evidence of quiescence; all mutation/gate callers still require explicit delivery state. Usage capture stays entirely in memory, reports aggregate known/estimated/partial/unknown metric counts and fixed Queue permission/reason categories, and never imports usage. A second metadata/release/control/branch readback rejects drift. Any critical check failure emits only its fixed failure-stage category.

This is release/readiness **readback**, not activation permission: `activationReady=false` and `deployedAcceptance=not_evaluated` even on a successful command. Older, restored, unverified or expired-source releases do not qualify this first readback. Artifact metadata availability does not verify sealed artifact or receipt bytes, the inventory does not prove query plans or database integrity, and no current production runtime state is claimed. This diagnostic alone, supplied unknown headroom or synthetic evidence cannot establish actual activation. The accepted revised capacity criterion is implemented separately from this diagnostic; it does not replace other actual admission controls. Owner authentication, notification delivery, actual observed quiescence, trusted durable/private multiday evidence storage, original sealed artifact verification, conservative current capacity reviews, fixture and retention execution, observed CPU samples and controlled Time Travel/rollback/no-replay proof still require the protected procedures below. They must not be inferred from this run.

## Protected controller qualification and retained phase evidence

After the reviewed current-main Release has completed normally in both
separate environments, the manual [Protected staging controller
qualification](../../.github/workflows/controller-qualification.yml) can
qualify the native hosted runner event/step identity without Cloudflare,
Access, provider or private-evidence credentials. It reads only the exact
GitHub staging environment and current manual first-attempt metadata, requires
the existing `unclaimed-v1` hold, and does not create or authorize any gate
controller, alter the hold, or claim custody. See [controller provenance](CONTROLLER-PROVENANCE.md). The separate [held delivery status](EXTERNAL-HOLD-STATUS.md) verifies only the explicitly delivered value, never the secret scope or idle transition; it cannot create admission or change the hold.

The [held epoch contract](HELD-EPOCH-CONTRACT.md), [retained original
custody](RETAINED-ORIGINAL-CUSTODY.md), [phase evidence writer](PHASE-EVIDENCE-WRITER.md),
[retained phase evidence](RETAINED-PHASE-EVIDENCE.md), [capture seam](DURABLE-CAPTURE-SEAM.md), [pilot full-observation windows](PILOT-QUEUE-WINDOWS.md),
[retention cleaned state](RETENTION-CLEANED-STATE.md), [bookmark recovery
contract](BOOKMARK-RECOVERY-CONTRACT.md), [retained native reported timing](RETAINED-NATIVE-TIMING.md),
[partial Free headroom](PARTIAL-FREE-HEADROOM.md), [held preclaim readiness](HELD-PRECLAIM-READINESS.md),
[held background observation](HELD-BACKGROUND-OBSERVATION.md), [canonical claim envelopes](EPOCH-CLAIM-ENVELOPE.md),
[retained pilot control receipts](RETAINED-PILOT-CONTROLS.md), [native startup SQL diagnostic](STARTUP-SQL-DIAGNOSTIC.md), and
[staging observability](../release/STAGING-OBSERVABILITY.md) are independent, fail-closed source building blocks. They do not yet execute a held fixture epoch, complete the
protected phase controller or replace actual owner-reviewed headroom,
quiescence, native device or provider validation. In particular do not claim
one-time original custody against an intermediate Release while the final
phase controllers are still changing; only the final reviewed same-source
Release can supply custody for the one-time resource-global epoch. No live
fixture, recovery, paid provider calibration or launch follows merely from a
successful read-only qualification or offline test.

### Staging recovery test scope (owner clarification, 2 January 2027)

For the application recovery part of #10/#11, use the practical isolated
worker rehearsal in the [operations design](../../docs/design/operations.md#practical-staging-recovery-rehearsal).
Actual local checkpoint/restore of a disposable synthetic database, recovery
barrier and re-delivery of newer retained messages is the application test;
no actual native D1 Time Travel result or deployed measurement follows from it.
The prospective protected multi-day controller/absolute ingestion-finality
and physical backlog proof designs above are not required merely to run or
accept that local test. Do not stop other host workloads. Real scoped staging
operations still require exact owned target, relevant paused controls, bounded
quiet observation and known-pressure/anomaly refusal. Existing true production
incident, quota/rate-limit, representative deployed CPU, isolation, provider and
activation protections remain; do not reinterpret this decision as a permission
to bypass an earlier action-specific refusal.

## Required observations

Record exact tested commit, sealed artifact digest, bundle/assets digest and actual deployed version readback. The CLI verifies all sealed build/migration bytes. Every sampled version must map to that same artifact; fixture binding changes may produce several versions.

Collect at least **100 complete, distinct deployed invocations per representative scenario** with invocation logging enabled, sampling rate 1, CPU, wall time, outcome, version, measured D1/Queue operations and private workload proof:

- `fetch_cold_auth`: protected JWT verification, including observed cold Worker/JWKS retrieval.
- `fetch_protected_assets`: protected Worker-first static routing and cache behavior.
- `fetch_max_grid`: authenticated 9 x 9 grid API read and representative history.
- `scheduled_dispatch_25` and `scheduled_repair_25`: representative dispatch/repair ticks, including measured full 25-job/row workloads.
- `scheduled_operations`: actual operations-only `45 * * * *` branch with representative retention work.
- `queue_results_100`: batch-1 consumer using the production adapter/parser and 100 synthetic result items.
- `queue_near_limit` and `queue_over_limit`: accepted near-1-MiB body and rejected oversized body through that same parser.

Include cold execution where reproducible and document limitations. Each scenario records `workload.maximumInvocations`, `partialInvocations` and `idleInvocations`, summing to its complete telemetry count. Scheduled scenarios must include measured maximum work and disclose the actual mix; the design requires 100 representative invocations, not 100 newly admitted full batches. The private workload proof must map each invocation ID to its actual work and support those counts. Idle ticks never count as maximum-work measurements. Fetch and ordinary Queue scenarios require the labelled workload for every sample. The verified oversized lost-hint probe permits its separately classified acknowledgements alongside exactly 100 full provider invocations. All samples, including idle ticks and failures, remain subject to the CPU gate. Review the workload distribution alongside the raw proof; a count or hash alone is not evidence of maximum work. Staging `FIXTURE_SCENARIO=ranked`, `near_limit`, `oversized` exercise the real adapter. Fixture generation adds conservative CPU overhead. No provider credentials, paid calls, budget bypasses or changed executable bytes are permitted. This collector does not trigger work, reset data or change configuration.

Also require a complete 245-job fixture run, zero unknown/failed/duplicate attempts or external provider calls, dispatch batch 25, queue batch 1 and concurrency at most 2. Every control in `CHECKS` must pass with proof: owner/machine auth, invalid identities, protected assets, alternate hosts, isolation, pause, external recovery lock, restored daily/budget caps and no paid replay.

## Precision

Workers Logs floors durations to whole milliseconds. CPU 0 is valid below 1 ms; 9 proves below 10 ms; 10 cannot distinguish 10 from 10.9 ms. The `floor-ms` contract accepts integer CPU below 10 and rejects that uncertain boundary, larger values, CPU-limit failures and unexpected outcomes. This is precision handling, not a voluntary percentile budget. Better precision requires supported platform evidence and a reviewed contract change. Local timers do not qualify. HTTP API p95 above five seconds is advisory only.

## Capture real telemetry

Supply protected `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` environment values. The query endpoint documents **Observability Write** or **Workers Observability Write** permission despite being read-only. Restrict it to the approved account. A private plan has `schemaVersion: 1` and `scenarios`, each containing exactly `id`, `workerName`, `versionId`, `from`, `to`, `expectedInvocations`. Use actual staging version IDs, finished Unix-millisecond intervals within seven days and actual harness counts. Isolate scenarios and allow ingestion to settle.

```sh
umask 077
node scripts/gates/collect.mjs --collect --plan /private/gate/plan.json --output-dir /private/gate/capture
```

Only `POST /accounts/{account_id}/workers/observability/telemetry/query` is called, with `dry: true`: a real query without saving it. Exact Worker/version/handler filters never filter CPU or outcome; scheduled queries include both documented handler values, `scheduled` and `cron`. Limits are five pages of 2,000 events/scenario, 30 seconds/request, 8 MiB/response and 32 MiB/scenario. Require query status `COMPLETED`, unsampled results, stable totals, unique cursors, all expected invocations and untruncated metrics. An empty documented ABR level means 1; any explicit sampling level other than 1 fails. No automatic retries. Capture again into a new directory after fixing failures; never omit failed samples.

Queue plans may use `expectedInvocations: "observed"` when duplicate deliveries make the count unknown in advance. After complete pagination the collector counts every invocation record, requires 100 to 2,000, and writes that exact numeric count into normalized evidence. The raw proof retains the original plan; verification independently derives the count. Console records do not increase it, and failures or distinct duplicate deliveries are not excluded. Fix the window from the resume intent through an observed closed, quiescent endpoint; do not adjust its boundaries to obtain a preferred count. If ingestion completeness is uncertain, compare a later capture of the same window and retain both; changed event sets invalidate the earlier evidence.

Private outputs are raw `proofs/<sha256>.json` and partial `telemetry.json`. Scheduled captures also produce a separately hashed workload proof when every invocation has an unambiguous valid completion record. The oversized Queue probe requires private facts and produces its own derived workload proof as described below. They cannot pass alone. Add actual deployment, fetch/Queue workload, cold-state, operation, completion, control and quota proofs. Evaluation re-derives samples and supported scheduled/Queue workload proofs from hash-verified raw captures and facts, rejecting changed counts, CPU values and omitted failures. If workload extraction fails, the collector still saves the raw capture and all CPU samples, records `workloadCapture` as unavailable and exits nonzero. It never turns missing work into idle samples.

If received bounded pages fail query or invocation validation, they are retained under private `diagnostics/` with a distinct diagnostic source and `eligibleForGate: false`. They are not proof references and the verifier rejects them. Transport failures or bodies that cannot be decoded within the capture limits may have no received pages to retain.

For current `cf` 1.4.0 discovery, run `cf cli search "query Workers observability invocation CPU logs"`, then `cf o11y telemetry query --help`. The command accepts `--body`, `--view events`, timeframe bounds, `--limit` up to 2,000, `--offset` and `--offset-direction next`. `--preview` executes server-side `dry: true`; `--dry-run` supplies no measurement. Prefer the collector to private JSON in shell arguments. The Cloudflare plugin can execute this same query after schema inspection using the explicitly approved account connection.

Current response shape is `result.events.events`, total `result.events.count`, classifier `$metadata.type=cf-worker-event`, timing/outcome/version under `$workers`. UI docs also mention `$cloudflare.$metadata.type`; the collector uses the documented API shape and fails on missing fields.

### Scheduled workload records

The scheduled handler emits `tallyman_scheduled_workload` once after obtaining an observed result. Its schema version is 1, with `branch` (`collector` or `operations`), `status`, `completed`, and eight integer counts: `unpaidClaimsRecovered`, `paidClaimsUnknown`, `deadlineJobsCancelled`, `deadlinePaidUnknown`, `publishedJobs`, `deletedJobs`, `deletedSummaries`, and `deletedAuditEvents`. Recovery/deletion counts come from successful D1 mutation metadata; publication counts require a resolved Queue send. An ambiguous send is not a confirmed publication. Expiry can retain counts for work completed before the handler stopped. Unexpected exceptions propagate without a successful completion record.

`worked` and `idle` refer only to these tracked counters. Heartbeat, admission, finalization, alerts and reads can still do work when all eight are zero. `benchmark_expired` and `recovery_locked` explicitly set `completed=false`. Do not classify the entire invocation from the status alone, infer missing fields as zero, or use these counters as D1/Queue billing totals. A resolved send also does not replace the durable `status=published` audit required by the repair-resume command.

The extractor accepts only an exact workload object in `source`, or a `source` string parsed once into that object. It joins a `cf-worker-log` to its single `cf-worker-event` through the documented `$metadata.requestId`, with matching Worker, version and handler. Event IDs and timestamp proximity are not substitutes for that association. Missing/duplicate records, truncation, errors, incomplete work or unsupported payload shapes make workload proof unavailable. The first real staging capture must confirm the deployed representation; the tool does not silently adopt another format.

The private proof classifies **tracked batch work only**: maximum means 25 published jobs for dispatch, 25 recovered unpaid claims for repair, or both 25 deleted jobs and 25 deleted summaries for operations. Other nonzero tracked counts are partial; all eight zero are idle within this narrow scope. Heartbeat, admission, finalization, alerts and reads can still occur. Every invocation remains subject to CPU validation. The proof retains every invocation's actual counters and Cloudflare association; the evaluator re-derives them and the workload mix rather than trusting a supplied hash or edited summary. Reconcile these records with D1 evidence and separately measure operation totals. Include this instrumentation in the sealed artifact before starting any measured cohort.

## Quotas and review

**Accepted 2 January 2027 NZDT:** the [risk-managed Free-tier criterion](../../docs/design/free-capacity-acceptance.md) replaces the complete measured daily quota prerequisite in #11. Actual Free plans/no paid feature activation, current point checks where available, conservative forecast, known-pressure refusal, actual representative completion and bounded quota/rate-limit deferral are required. Latest available UTC account/application observations retain true measured/estimated/partial/unknown status, never fabricated zero or guaranteed headroom. Incomplete telemetry alone does not fail the capacity criterion. All CPU, auth, recovery, actual evidence and downstream gates remain. The version-2 final schema now requires `capacityPolicy: "risk_managed_free"`, an explicit row for each of the twelve roles, proof hashes for known rows and explicit null only for unknown quota proof. A capture is at most one hour old; known current-day observations with older observation or window end remain stale advisories and their known pressure still refuses. `capacity_review` passing means conservative risk review, not independently guaranteed headroom. The complete deployed evidence also requires the actual `free_plan_no_paid_features` and `quota_rate_limit_safe_deferral` control proofs and zero quota-limit failures for the representative completed run. Old v1 final evidence cannot pass. This candidate source does not establish any actual deployment acceptance.

Checked account limits: 100,000 requests/day, 10,000 Queue operations/day, 5 million D1 reads/day, 100,000 writes/day, 500 million log bytes/day, 5 GiB D1 storage, 10 databases, 50 Access seats. Application stops: 7,500 Queue operations, 2.5 million reads, 50,000 writes/day and 350 MB (350,000,000 bytes)/database. Forecasts must leave positive headroom. Queue forecast requires `245 * 3 * 10 = 7,350` retry/repair operations plus every available known usage amount; benchmark consumption may require a later UTC window. D1 forecasts use measured amplification, not the design's estimated 30-60 writes/job.

Use supported dashboard/Analytics/GraphQL usage datasets, preserving UTC window, scope and sampling limitations. Adaptive invocation percentiles do not replace individual CPU observations. Actual D1 `meta.rows_read`/`rows_written` and Queue counters/usage support operation totals. No paid Logpush, Tail Worker, R2 or extra infrastructure is required.

Proofs are private JSON whose exact bytes match their filename/hash. The CLI verifies permissions, hashes and reference coverage; telemetry and scheduled/oversized Queue workload additionally have raw-capture verifiers. Queue facts are referenced through the verified workload receipt and must match the sealed artifact. Other proof assertions require trusted operator review. A JSON flag/hash does not prove workload semantics or deployed provenance. Never accept generated or pull-request-provided test evidence as deployment evidence.

```sh
node scripts/gates/cli.mjs --evidence /private/gate/evidence.json --artifact-dir /private/release/artifact --lockfile package-lock.json --commit "$TESTED_COMMIT" --private-report /private/gate/report.json
```

Paths are illustrative. `TESTED_COMMIT` is the trusted tested revision. Disable shell tracing. Exit 0 requires a complete pass; otherwise exit 1. Reports cannot overwrite existing files. Stdout contains fixed aggregate pass/fail categories and advisory codes only. Private metrics, identities, digests, versions, URLs and raw errors are withheld. No evaluation enables scans, approves deployment or clears a lock.

## Official sources checked 2026-12-30

No account queries or mutations were performed while preparing this tooling.

- [Workers Logs fields and timing precision](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [Observability API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/)
- [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [GraphQL Workers analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/)
- [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and [limits](https://developers.cloudflare.com/d1/platform/limits/)

## Offline bounded staging planner

`plan.mjs` produces a proposal only. It makes no network calls, provisions nothing, imports no fixtures, activates no triggers and resets no accounting. It never approves #11 or live calibration. Its input and output use the existing private-file permissions/path checks; stdout contains only generic counts, reservation totals and unresolved headroom status.

```sh
node scripts/gates/plan.mjs --input /private/gate/planning-input.json --output /private/gate/workload-plan.json
```

Supply a closed JSON object with these fields. All timestamps are Unix milliseconds. Supply actual current ledger values, including recovery reservation offsets; an empty staging database must be observed, not assumed.

| Field | Required value |
| --- | --- |
| `schemaVersion`, `environment` | `1` (legacy) or `2` (risk-managed), `"staging"` |
| `startAt` | Proposed first work time from now through the next 24 hours |
| `ledger.observedAt` | Current ledger read time, no more than one hour old |
| `ledger.developmentReservedMicrousd` | Cumulative held development reservations across every month, including recovery offsets |
| `ledger.monthly` | Array of `{month, capMicrousd, reservedMicrousd}` for each planned Auckland admission month, including the retention fixture's historical month; use observed held totals including recovery offsets and preserve tighter caps |
| `ledger.utcDayStart`, `ledger.paidAttemptsToday` | Current UTC midnight and distinct paid-intent count, including recovery evidence |
| `usage` | V1: array of current observations or explicit unknown entries; `[]` means all are unknown for legacy planning. V2: the exact private version-2 capacity review object below, all twelve roles and positive conservative forecasts |

Each usage entry identifies an existing `QUOTAS` key from `contract.mjs`. An unavailable metric is exactly `{ "id": "account_d1_rows_read", "status": "unknown" }`. A known entry has exactly `id`, `status: "known"`, the matching `scope`, `source: "cloudflare"`, `observedAt`, `windowStart`, `windowEnd`, `used`, and `plannedAdditional`. Counts must be nonnegative integers. Daily windows start at current UTC midnight; observations and window ends must be fresh within one hour. Include the expected remaining benchmark workload in the supplied forecast. The planner checks the supplied values but cannot verify their provenance or derive unmeasured D1 amplification.

The reset-free proposal holds **395 new synthetic jobs, reserving 987,500 micro-USD** under the existing cumulative USD 1 development guard and monthly application guard. Of these, 345 enter the fixture submission path; 50 are never-published, unpaid retention fixtures. Only 12,500 micro-USD remains when prior held reservations are zero. The planner requires observed capacity, refuses insufficient reservations and never refunds old work or treats a new month as a new development allowance:

- The successful 245-job pilot uses one `near_limit` fixture profile for the whole run. That profile contains 100 synthetic result items. Its first and second disjoint 100-invocation cohorts cover `queue_results_100` and `queue_near_limit`; 45 further successes finish the pilot. No invocation is counted twice, and no binding/version change is needed within its scheduled observation window.
- Two separate oversized fixture scans contain 81 and 19 jobs. The 9 x 9 scan has **one keyword**, and supplies the maximum-grid read with honestly reported unknown quality. It is not represented as an additional successful full-grid measurement.
- The complete pilot is allocated to a UTC day with capacity for all 245 intents. Existing intents or a late start defer it. The oversized scans use a later UTC day. Future-day usage is explicitly unobserved and requires readback before dispatch.
- Two separate quarter-hour windows each propose 100 representative scheduled invocations: dispatch, then repair. Each reserves a setup quarter after the cohort's scheduled time before its first proposed tick; repair includes natural lease expiry. Derive the capture interval from the actual first invocation and verify all 100 ticks. Activation or Cron propagation delays are not samples. Use the proposed 26-hour finite expiry, strictly after the final observed tick: with this setup gap the 100th tick is at scheduled time plus 25 hours, so an expiry at exactly 25 hours excludes it. Delays must still fit the existing 26-hour cohort limit. Both windows require an actual observed maximum batch of 25, with per-invocation workload counts. These are not claims of 100 full batches. Real unpaid claims from the oversized cohort can expire to measure claim recovery. Lost-message republication is a separate check that needs genuine prior publication evidence, a controlled delivery interruption, and the four-publication bound. Never invent old timestamps or publication audit rows to label fresh jobs as repair.
- After those windows, import 50 explicitly aged synthetic retention jobs under the same reservation guards. Five ordinary deadline-maintenance passes under both collection pauses must cancel their unpaid jobs and finalize 50 summaries before operations capture. The operations-only branch cannot terminalize pending jobs.
- Then 100 operations-only invocations occupy an isolated 100-hour window on `45 * * * *`. This fixture supplies two full 25-job/25-summary deletions and, if no other eligible history exists, 98 idle retention invocations. Verify actual counts and disclose any different mix. This does not establish a maximum 100-row audit cleanup or maximum work in every alert/CPU-signal branch. The combined timing proposal is about 153 hours, within the seven-day evidence window. Remove the dispatcher trigger and verify quiescence before operations capture. Inclusive telemetry upper bounds end one millisecond before the next window so boundary ticks are not counted twice.

The staging preparation tool below seeds the submission cohorts with normal schema, immutable accounting and budget guards, starting jobs pending and businesses disabled. The current weekly admission requires Wednesday noon and calibration accepts at most three points; neither is the setup path for this plan. The planner itself executes nothing. The bounded commands below handle submission and retention setup. Controlled delivery resume, bounded loss arming, version-preserving closure and private capture are provided below; complete the live evidence before claiming a pass. Pause and verify quiescence before the later oversized profile change, keep executable bytes unchanged, and record real version readback and actual capture intervals. Respect normal 24-hour scan deadlines; planned timing is not a guarantee of completion. Do not enable future-dated fixtures early: the dispatcher currently checks their deadline, rather than waiting for their scheduled time.

The nominal 1,035 Queue operations are only a lower bound for 345 writes/reads/deletes. The 50 retention jobs add no Queue publications or paid attempts. Repair/delivery overhead, retention setup and D1 usage remain unmeasured. Missing or stale observations remain unknown. A supplied quota deficit produces `blocked_headroom` in legacy v1 or `blocked_capacity` in v2 and exit 1; malformed v2 inputs refuse. A v2 `reviewed_risk_only` proposal includes categorical incomplete/stale counts, never measured remaining capacity. Otherwise exit 0 means only that a proposal file was created. No output claims a passed measurement gate, future account capacity, or execution authorization. Re-read budgets, daily attempts and account headroom before each eventual work window.

## Retention fixture and operations capture

`retention-fixture.mjs` exports the pure `buildRetentionFixture({runId, sourceCommit, now})` builder. Its 32-statement batch creates five disabled configs, ten synthetic keywords per config and one included grid point: 50 pending unpaid jobs, with 125,000 micro-USD held permanently. The protected import command below wraps it in one atomic transaction with source, CPU and budget assertions. It does not enable a business, publish a job, create a provider intent, fabricate a result, finalize a scan or delete data.

Creation times and the retained import marker use the actual current clock. Only the schedule is deliberately historical, explicitly labelled as synthetic and never a historical provider observation. The shared `retentionFixtureTiming(nowSeconds)` helper selects the first UTC day of the month 14 months before import, safely earlier than the 13-month retention boundary, and derives its Auckland budget month. The planner uses that same helper at its proposed import time and outputs milliseconds. Supply a fresh observed ledger entry for that historical month, including recovery offsets and any tighter cap; missing capacity is not zero. Recompute at actual import time, especially across a month boundary, and stop if the required month or capacity differs.

All normal schema, reservation and recovery triggers remain active. The historical schedule must be later than `recovery_control.blocked_before`; an already advanced barrier makes the fixture ineligible. Order the recovery rehearsal accordingly and never lower the barrier. Existing unfinished work, schedules, enabled businesses or conflicting IDs refuse the entire batch. No previous paid timestamp, scan identity, reservation, cap or result is rewritten.

Keep `SCANS_ENABLED=false`, D1 collection paused and businesses disabled during five ordinary collector maintenance passes at the actual current time. Each pass expires and finalizes one old scan. Confirm 50 cancelled unpaid jobs, 50 one-point summaries and current completion times before starting the operations-only window. Its hourly branch only deletes eligible terminal detail; it cannot prepare these rows itself. Retain the observed date range, row counts and unchanged reservation totals privately. A SQL seed alone is not a measured workload.

With no additional eligible history, the 100 captured operations invocations contain two full batches of 25 jobs and 25 summaries, followed by 98 idle retention ticks. These are maximum **job and summary deletion counts**, not a claim about 100 audit deletions or every operations branch. Record actual per-invocation counts, audit cleanup and alerts separately. Keep the same sealed executable bytes across all scenarios; the 25-row limits must be included before the benchmark begins. Cleanup retains scan/accounting tombstones, configs and unresolved paid evidence. All 395 reservations still total 987,500 micro-USD afterward, and reseeding cannot recover that capacity.

### Protected retention commands

Use the same protected, serialized operator context and private-file rules as submission preparation. After the oversized cohort has actually finished, stop it, verify quiescence and restore the same sealed artifact. Use that restoration result's `release` as the new paused source identity. Pause the owned staging Queue with `queue-control.mjs pause` if needed, then verify quiescence again. Both manifests, a passed source release, zero Worker Cron, paused Queue delivery and both collection pauses are required. Provider credentials and bindings are forbidden.

The private retention request is exactly `{schemaVersion: 1, environment: "staging", runId, release}`. `runId` is a unique lowercase slug of at most 32 characters. `release` has the same closed `commit`, `runId`, `runAttempt`, `artifactDigest` and `versionId` fields as a submission fixture request. The import clock and historical schedule are computed by the command; do not supply fabricated timestamps.

```sh
node scripts/gates/prepare-retention.mjs prepare --apply --environment staging --request /private/gate/retention-request.json --artifact-dir /private/release/artifact --headroom /private/gate/retention-headroom.json --budget-month YYYY-MM --quiescence-verified --headroom-reviewed --output-dir /private/gate/import-retention
```

`--budget-month` must match the reviewed plan and the month derived from the actual import clock. The command reads current policies and all held reservations, including recovery offsets; it preserves tighter limits. An absent historical-month policy is eligible for normal creation only when the database positively shows no held amount in that month. A month rollover, insufficient capacity, CPU/source change or ambiguous batch response refuses a successful receipt. The exclusive private intent remains available for inspection; never replay it automatically.

Start ordinary maintenance with a finite expiry that leaves time for setup and the later 100-hour capture:

```sh
node scripts/gates/retention-window.mjs start-maintenance --apply --environment staging --prepared /private/gate/import-retention/result.json --artifact-dir /private/release/artifact --headroom /private/gate/maintenance-headroom.json --until EPOCH_SECONDS --quiescence-verified --headroom-reviewed --output-dir /private/gate/start-maintenance
```

This changes only `STAGING_BENCHMARK_UNTIL` before installing the dispatcher Cron. The expiry must be in the future and no later than seven days after import. Startup rejects an expiry that cannot accommodate five planned quarter-hour ticks, a handoff interval and the following 100-hour operations window. It preserves executable bytes, all other bindings, disabled businesses, both collection pauses and paused Queue delivery. An expired old deadline must be replaced before maintenance can run. A deadline profile is recorded privately and in D1; the same resulting Worker version is retained through operations capture.

After ordinary maintenance has produced all five cancelled scans and 50 matching summaries, finish the maintenance phase:

```sh
node scripts/gates/retention-window.mjs finish-maintenance --apply --environment staging --maintenance /private/gate/start-maintenance/result.json --output-dir /private/gate/finish-maintenance
```

The command verifies the genuine deadline cancellations and removes only the dispatcher Cron. Its receipt does **not** establish quiescence. Verify that all earlier invocations have ended, obtain fresh account headroom and then start operations capture:

```sh
node scripts/gates/retention-window.mjs start-operations --apply --environment staging --maintenance /private/gate/start-maintenance/result.json --finished /private/gate/finish-maintenance/result.json --artifact-dir /private/release/artifact --headroom /private/gate/operations-headroom.json --quiescence-verified --headroom-reviewed --output-dir /private/gate/start-operations
```

Only `45 * * * *` is installed. The finite expiry must cover the first eligible `:45` tick and the following 100-hour capture window. That first boundary is fixed before the Cron mutation; slow setup cannot silently advance it and exclude an early cleanup invocation. If the boundary is crossed before setup is confirmed, inspect the private intent and actual invocations before replanning. Record actual invocation and workload counts. No resident command waits for the full window. Source, profile, cohort, CPU and accounting journals remain guarded, and collection stays paused throughout.

After capture, or to stop an interrupted phase, use that phase's intent or result:

```sh
node scripts/gates/retention-window.mjs stop --apply --environment staging --run /private/gate/start-operations/result.json --output-dir /private/gate/stop-retention
```

Stop remains available after expiry and after eligible jobs and summaries have been deleted. It verifies the current run's durable source/profile association before changing controls, so a stale receipt cannot stop newer work. It preserves permanent reservations and audit evidence, keeps both collection pauses and Queue delivery paused, and removes only the phase's owned Cron. General emergency pause remains a separate [operations command](../ops/README.md).

Failed starts independently attempt both collection pauses and removal of their owned Cron. Collection pauses alone do not suppress retention or maintenance handlers. A cleanup-incomplete error requires verification of actual controls and Cron; an ambiguous removal is not automatically replayed. These commands establish setup and cleanup receipts; they do not assemble or pass the deployed evidence gate.

## Paused staging fixture preparation

`prepare-fixtures.mjs` imports one bounded cohort into the owned staging database. It never enables businesses, clears pauses, sets a provider profile, activates Cron, publishes Queue messages or calls DataForSEO. Use the protected owner operations context and serialized `tallyman-cloudflare` concurrency group shared with deployment and recovery. Do not run simultaneous local operations sessions.

```sh
node scripts/gates/prepare-fixtures.mjs prepare --apply --environment staging --request /private/gate/fixture-request.json --artifact-dir /private/release/artifact --output-dir /private/gate/import-pilot
```

Inject protected `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TALLYMAN_ACCESS_EMAILS` and `ACCESS_SERVICE_TOKEN_ID`. The request is strict private JSON, outside this checkout with mode 0600:

| Field | Meaning |
| --- | --- |
| `schemaVersion`, `environment` | `1`, `"staging"` only |
| `runId` | Stable lowercase slug, at most 32 characters, used for deterministic fixture identities |
| `stage` | `"pilot"` for 245 jobs, or `"oversized"` for separate 81-job and 19-job scans |
| `scheduledAt` | Unix **seconds**, quarter-hour aligned, from now through the next 24 hours; unlike the planner's milliseconds |
| `release` | Exact `{commit, runId, runAttempt, artifactDigest, versionId}` from the passed staging release and deployed version readback |

Use the same `runId` for both stages. The importer creates fixed synthetic identities, centre and phrases through the normal config validator. Arbitrary pilot identities and provider credentials are not request fields. It verifies the sealed build and migrations, both ownership manifests, Free subscriptions, Access and isolated bindings, fixture transport, absent provider credentials, disabled alternate hostnames, zero Cron Triggers and a matching passed private release record. It requires both pauses, inactive recovery, disabled production spending, no schedules and no unfinished jobs. Import the oversized cohort only after the pilot finishes. Both manifests must be complete, including the provisioned but paused production environment; preparation provisions nothing.

One atomic parameterized D1 batch creates configuration, held reservations and pending unpaid jobs. Existing tighter monthly/development caps and recovery offsets remain effective. Normal schema triggers remain enabled. Repeated or conflicting IDs are refused; the importer never adopts, rewrites or resets old work. Both stages reserve 862,500 micro-USD when the remaining budget permits them. No reservation is refunded because the provider is synthetic.

A private `intent.json` precedes the only mutation; `result.json` records successful readback. Files are created exclusively and must stay out of public CI artifacts. A failed or lost response can mean the import succeeded: inspect the IDs in the intent before retrying. There is no automatic retry or cleanup. Public output contains aggregate counts only. A preparation marker is not a calibration or production approval.

Preparation does not establish queue drain, CPU, quota headroom, parser success or a passed measurement gate. Activation verifies profile/version before enabling eligible businesses, keeps D1 paused until its final activation check, and rechecks daily capacity/account usage. Actual repair and representative retention workloads still need to be demonstrated. Audit cleanup alone does not measure terminal-job retention. Live execution and evidence remain outstanding under #11.

## Bounded staging activation and stop

Run these commands in the same protected, serialized owner operations context as preparation. The prepared receipt, sealed artifact, both manifests and current release must agree. Ordinary activation supports only the untouched `pilot` or `oversized` cohort. The explicit claim-repair path below accepts only its 25 recorded unpaid claims after natural expiry. Activation refuses a future scheduled time, an elapsed scan deadline, pending unrelated work, active recovery, unreviewed CPU failure, invalid capacity review, known quota pressure/insufficient forecast margin or insufficient held budget. Incomplete telemetry alone is not a v2 capacity refusal. It does not create a calibration or production approval.

```sh
node scripts/gates/start.mjs start --apply --environment staging --prepared /private/gate/import-pilot/result.json --artifact-dir /private/release/artifact --headroom /private/gate/headroom.json --until "$BENCHMARK_UNTIL" --quiescence-verified --headroom-reviewed --output-dir /private/gate/start-pilot
```

`BENCHMARK_UNTIL` is an absolute Unix-second deadline, later than activation and at most 26 hours after both activation and the cohort's scheduled time. The normal 24-hour job deadlines remain unchanged. Start verifies the normal batch-1, concurrency-2 consumer limits and account Cron capacity, selects `near_limit` for the pilot or `oversized` for the rejection cohort, and installs only `*/15 * * * *`. It preserves the code and other bindings. It enables the Worker hard switch while D1 remains paused, then atomically verifies the prepared cohort and accounting, enables only its businesses and clears D1 pause last. The CPU review row is compared byte-for-byte inside that transaction, so a newly recorded CPU failure prevents activation.

The two review flags attest to actual owner checks; they are not automatic evidence. Quiescence means every earlier invocation carrying old bindings has ended. Confirm it from actual observations and current platform propagation/runtime bounds. An empty Queue, disabled Cron, current binding readback or expired lease alone cannot prove it. Do not start another operations session while this one is running.

For historical/legacy strict input, the private headroom file contains exactly `schemaVersion: 1`, `environment: "staging"`, `capturedAt` and `quotas`. Times in this file are **milliseconds**. Supply every `QUOTAS` entry as `{id, scope, source: "cloudflare", observedAt, windowStart, windowEnd, used, plannedAdditional}` with current observations and reviewed forecasts. Daily windows start at current UTC midnight; captures, observations and window ends must be within one hour. Each measured usage plus forecast must stay strictly below its limit. Queue forecasts include at least `cohortJobs * 3 * 10` operations. Request, D1 read/write and logging forecasts must be positive and reflect all remaining work and shared-account usage. This paragraph describes the legacy v1 command. Do not insert zero for an unknown metric. The explicit v2 staging phase capacity review is now supported by the same entry point: exact `{schemaVersion:2,environment:"staging",capacityPolicy:"risk_managed_free",capturedAt,quotas}`, using the [risk-managed contract](../../docs/design/free-capacity-acceptance.md). It has no proof hashes in the phase input; every known and unknown row is explicitly classified and planned. Existing actual Free plan, known-pressure, forecast and admission guards remain. The separate production calibration preflight remains strict v1. Operator-supplied values alone cannot establish deployed quota proof or the CPU gate.

Staging background handlers honor `STAGING_BENCHMARK_UNTIL` using current time. An active staging collector requires a valid deadline; production rejects this binding. Expired scheduled and Queue handlers start no new database, Queue or provider operations after observing expiry. Work already issued cannot be cancelled. Expired Queue deliveries are acknowledged, while any durable paid intent remains irreversible. Expiry does not remove Cron, establish quiescence, finalize pending jobs or refund reservations.

```sh
node scripts/gates/stop.mjs stop --apply --environment staging --activation /private/gate/start-pilot/result.json --output-dir /private/gate/stop-pilot
```

Stop first verifies exclusive cohort ownership, durable profile/activation associations and the full profile binding inventory. A successful activation receipt must match the latest and active Worker version. A failed-start intent resolves its durable profile and historical bindings; a hard-off cleanup version is allowed only while those bindings and cohort ownership still match. If no profile association exists, cleanup is allowed only when both pauses are already set, all businesses are disabled and Cron is empty. Otherwise identify current ownership before using the separate incident-pause procedure. Stale receipts and unrelated Cron are refused before any mutation.

For a verified owned run, stop sets both collection pauses before removing the dispatcher Cron and disabling its businesses. It rechecks ownership before removal and guards the final journal/cohort mutation in D1. Stop preserves job outcomes, paid intents, reservations and caps. If start failed before writing its result, use its retained `intent.json` for cleanup. Expired windows remain eligible for owned cleanup. A stop receipt does not assert that older invocations have ended.

Start and stop write exclusive private intent/result receipts. The profile receipt records the actual source and profile version; activation records the actual enabled version and sealed artifact identity. Never publish these files, raw bindings or quota captures as public CI artifacts. A failed or lost mutation response requires inspection of the retained intent, current bindings, Cron and D1 audit before any new operation. Commands do not automatically replay an ambiguous mutation. A failed start attempts both pauses; verify them independently if cleanup itself fails. Cron may remain installed until stop succeeds.

Before the next cohort, stop, verify all old invocations ended, inspect terminal outcomes and re-read UTC-day headroom. Preparation requires a current passed paused release. Profile and hard-switch changes can create different Worker versions. Use the same-artifact restoration command below to establish a new paused baseline while preserving the original artifact identity. The normal release workflow always rebuilds, and a rerun changes the run identity; neither is the inter-cohort restoration path. Do not edit a release record to adopt a changed version or rebuild the application between measured cohorts. Preserve the original held reservations and prior results. Any unfinished jobs require explicit investigation, not deletion or a reset to pending.

These commands exercise prepared cohorts through the ordinary dispatcher and consumer. The following sections cover claim recovery, delivery resume, bounded lost-hint setup and retention windows. Automatic sequencing, the other scenario/control/quota evidence and actual deployed measurements remain open in [#11](https://github.com/niobium-nz/tallyman/issues/11).

## Genuine unpaid-claim repair setup

Use the already prepared 100-job `oversized` cohort, after the pilot has finished and its sealed artifact has been restored. This setup reserves no new jobs. Keep both scan pauses, zero Cron and inactive recovery. First pause delivery on the owned staging Queue:

```sh
node scripts/gates/queue-control.mjs pause --apply --environment staging --output-dir /private/gate/pause-oversized-queue
```

An omitted `settings.delivery_paused` is unknown, not false. The ordinary local pause command above now refuses that omitted field unless the future protected initial-pause runner supplies an independently verified private journal. The source-only initializer can make a single more-restrictive pause request after the exact owned Queue and all existing consumer settings, active/latest Worker bindings, both hard-off controls, zero Cron, no recovery and closed idle/production-spending aggregate checks. The protected runner, real storage proof and review are not yet available; no local flag or caller-controlled path can select this initialization. Initialize before preparing any fixture cohort; if the field is omitted after any cohort has pending work, stop rather than relaxing the idle predicate. It records the original omission as `beforePaused: null` in an exclusive local and independently verified create-only private intent before any PATCH; no malformed boolean or contradictory observation qualifies. It requires a fresh unchanged configuration and a second omitted observation before issuing the pause, followed by an independent explicit-true readback and unchanged configuration/Worker/controls. It never claims quiescence. If a write or readback is ambiguous, stop and preserve the private intent; do not retry under the same or a different output directory or proceed to fixture activation. Generic pause/resume, readiness (which can report unknown), activation, restore and every other strict state predicate are unchanged. The protected owner context and durable private intent directory are still mandatory; this is not a way to skip an execution gate.

This command verifies the owned producer/consumer and changes only `delivery_paused`. It neither drains the Queue nor proves that earlier invocations have ended. Review fresh quiescence **after** pausing delivery. Then use fresh account headroom covering the full 100-job cohort and repair overhead:

```sh
node scripts/gates/prepare-claims.mjs prepare --apply --environment staging --prepared /private/gate/import-oversized/result.json --artifact-dir /private/release/artifact --headroom /private/gate/claim-headroom.json --until EPOCH_SECONDS --quiescence-verified --headroom-reviewed --output-dir /private/gate/prepare-claims
```

The command configures the oversized fixture profile while all jobs are untouched, then makes exactly 25 ordinary unpaid claims in one guarded D1 transaction. It uses the same claim SQL as the consumer, fresh claim tokens, the actual current time and the ordinary 60-second lease. Businesses remain disabled, both pauses stay set and Queue delivery stays paused. Exclusive private receipts and an insert-only D1 marker identify the exact claims; ambiguous responses require inspection, never automatic replay. The remaining 75 jobs stay untouched and pending. No provider call or publication occurs during setup.

Wait for the real lease to expire, then activate with the same finite `--until` value and fresh headroom:

```sh
node scripts/gates/start.mjs start --apply --environment staging --prepared /private/gate/import-oversized/result.json --claims /private/gate/prepare-claims/result.json --artifact-dir /private/release/artifact --headroom /private/gate/repair-headroom.json --until EPOCH_SECONDS --quiescence-verified --headroom-reviewed --output-dir /private/gate/start-repair
```

This path verifies the existing profile version and its exact D1 journal instead of configuring the profile again. The activation transaction accepts only the 25 expired claims and 75 untouched pending jobs. It enables the Worker and cohort, then installs dispatcher Cron **after** activation: ordinary maintenance can repair leases even while scans are paused, so installing Cron earlier would consume this workload before activation. Queue delivery remains paused. The next actual scheduled invocation can repair the claims and publish work through the ordinary scheduler. Capture its real workload counts and CPU; the setup receipt is not recovery evidence.

Each actual unpaid recovery now inserts `claim_recovered` with the original token, lease and real recovery time in the same D1 batch that clears the claim. The command below requires all 25 original recovery events and genuine `queue_publication` records marked `published`, with matching job timestamps. Heartbeats, pending states or publication intents alone are insufficient.

### Resume the repaired cohort

**Arm the lost-hint probe before running resume.** Follow the arming command in the [next section](#remaining-lost-hint-probe) first, after genuine recovery/publication and while delivery remains paused. Resuming first permanently prevents arming this cohort; a reset or new reservation is not a substitute. Then use the successful activation result and its matching claim-preparation result, with newly reviewed headroom:

```sh
node scripts/gates/resume.mjs resume --apply --environment staging --activation /private/gate/start-repair/result.json --claims /private/gate/prepare-claims/result.json --artifact-dir /private/release/artifact --headroom /private/gate/resume-headroom.json --headroom-reviewed --output-dir /private/gate/resume-repair
```

Resume verifies the sealed artifact and durable source/profile/activation journals, the actual active/latest Worker version and bindings, Free eligibility and Access routing, owned paused Queue, dispatcher-only Cron, reviewed CPU state, normal budgets and remaining daily intent capacity. A bounded D1 snapshot requires all 100 canonical jobs still pending and unpaid, the 25 genuine recoveries and their completed publications, no cohort delivery records and no unrelated unfinished work. Later legitimate publications for the other cohort jobs are allowed. These checks do not establish exactly which messages the Queue contains or prove lost-publication repair.

The existing scan deadlines and benchmark expiry must leave **more than two hours** at the last pre-resume check. That reserve covers the remaining three dispatch ticks, bounded consumer work, waits and margin; it is not a delivery guarantee. There is no deadline override. Private intent files and an insert-only D1 resume-intent journal precede the single Queue change. A compare-and-swap assertion rejects changed evidence, controls, CPU or accounting before recording that journal. Resume changes only delivery pause; jobs may progress immediately once delivery is enabled, so postchecks retain the pre-resume evidence rather than demanding unchanged pending rows.

An ambiguous mutation or lost response is not permission to retry. Preserve the private and durable intents, inspect ownership and the actual Queue/deployment state, then use the ordinary stop command with the original activation receipt if containment is needed. Stop leaves Queue delivery unchanged; after both pauses and zero Cron are verified, the Queue pause command can re-pause that owned Queue. Neither command establishes quiescence. Never run concurrent operations sessions.

Actual deployed lost-hint recovery and workload/CPU evidence remain outstanding. Do not improvise a Queue purge or treat an approximate zero backlog as quiescence. Keep all claim tokens, Queue metadata and receipts private. Never edit lease timestamps, reset paid intents or replay claims to create more benchmark samples.

### Remaining lost-hint probe

The staging consumer can deliberately acknowledge one genuinely published hint before claiming its still-pending unpaid job, then use ordinary one-hour republication and consume that later publication. It uses the existing oversized cohort. This tests application recovery after an application-discarded hint; it does not demonstrate Cloudflare losing a message. Arming, runtime, closure, private capture and gate verification are implemented. Local tests and receipts cannot establish deployed evidence; the live probe remains a release gate.

Before the cohort's first delivery resume, `loss-probe.mjs` selects the first canonical recovered job, requires its single genuine completed publication, and writes an append-only arm under the same canonical snapshot guard as resume. It verifies the sealed artifact, durable source/profile/activation, active/latest version, staging fixture bindings, paused Queue, CPU review, headroom, remaining time and normal accounting. Existing arm or resume markers prevent rearming. No job state, reservation, Worker setting or Queue setting is changed by arming.

```sh
node scripts/gates/loss-probe.mjs arm --apply --environment staging --activation /private/gate/start-repair/result.json --claims /private/gate/prepare-claims/result.json --artifact-dir /private/release/artifact --headroom /private/gate/loss-headroom.json --headroom-reviewed --output-dir /private/gate/loss-arm
```

Retain the private intent/result and use the ordinary resume command. Resume validates the arm and includes it in its snapshot comparison. An ambiguous arm response is not permission to repeat the command. Inspect the durable arm and private intent before any further operation; neither missing local output nor elapsed time authorizes rearming.

New Queue envelopes use version 2 with the existing publication audit ID. Delivery audit rows preserve that attribution. The consumer's claim statement atomically excludes the armed original and legacy messages without attribution, closing the race between an earlier read and arming. Original-publication duplicates remain acknowledgement-only after the arm deadline and after later completion; the approval is not removed by routine audit retention. An armed job may claim only through a different genuinely completed publication at least one hour after the original. Existing one-paid-intent, publication-count, deadline and budget guards remain in force. Production cannot create the staging fault.

Cloudflare documents acknowledgement semantics but `ack()` has no remote receipt. One durable drop-intent owner acknowledges, then attempts a guarded pending/unpaid observation. A staging `tallyman_queue_workload` record reports what actually completed. Missing or ambiguous post-ack evidence leaves the probe unverified, while the original stays suppressed. Only the actual provider adapter followed by a saved outcome can produce a full provider-work record; test-injected collection cannot qualify. Retain all raw records privately and join them to successful Cloudflare invocations. No new paid attempt, timestamp reset or replay may manufacture proof.

The Queue workload verifier checks raw telemetry against canonical cohort data and durable publication/drop/delivery/paid-outcome evidence. It requires full oversized-provider work for all 100 distinct jobs with one paid intent each, then classifies the deliberate acknowledgement and supported duplicates separately. All 101 or more invocations remain subject to CPU/outcome validation; retries, unexplained work and missing records cannot qualify. The evaluator accepts this mixed workload only for `queue_over_limit` with a re-derived, artifact-bound proof: exactly 100 maximum invocations, at least one partial acknowledgement and no idle work. Other Queue scenarios retain their all-maximum rule. The cohort reservation stays 250,000 micro-USD; include extra publication, delivery, D1 and logging work in headroom.

Complete the arm/resume/provider work early enough to respect the ordinary 24-hour job deadlines. Keep the same dispatcher profile running until the separate scheduled-repair capture has all 100 actual representative ticks, including genuine maximum recovery work; completion of the 100 Queue jobs alone does not finish that scheduled scenario. Record its actual window and remain within the finite 26-hour profile. After both requirements are met and the later publication has recovered the armed job, begin closure. This verifies the sealed artifact, current latest/active version, bindings, owned Queue/Cron, canonical results, accounting and absence of unrelated work. It records an exclusive private intent and insert-only journal, atomically pauses D1 collection, removes only the owned dispatcher Cron, then pauses Queue delivery. It never changes Worker settings or the measured version. Existing delivery records must remain unchanged; legitimate in-flight duplicate records may appear before quiescence. The first result explicitly does not claim quiescence.

```sh
node scripts/gates/close-queue-capture.mjs begin --apply --environment staging --arm /private/gate/loss-arm/result.json --resume /private/gate/resume-repair/result.json --artifact-dir /private/release/artifact --output-dir /private/gate/queue-close-begin
```

Observe that all earlier invocations have finished after the confirmed pause. Supply that actual Unix-second observation as `QUIESCENCE_OBSERVED_AT`; elapsed time alone is insufficient. Finish rechecks ownership, pauses, absence of Cron, immutable cohort data and all phase journals. It refuses later activity that contradicts the observation and atomically records the closed interval. Its `from` is the original resume-intent time and its `to` is this observation, in milliseconds. These boundaries must not be adjusted to select favorable samples.

```sh
node scripts/gates/close-queue-capture.mjs finish --apply --environment staging --run /private/gate/queue-close-begin/result.json --artifact-dir /private/release/artifact --quiescence-verified --quiescence-observed-at "$QUIESCENCE_OBSERVED_AT" --output-dir /private/gate/queue-close-finish
node scripts/gates/capture-queue-facts.mjs capture --collect --environment staging --run /private/gate/queue-close-begin/result.json --closed /private/gate/queue-close-finish/result.json --artifact-dir /private/release/artifact --output-dir /private/gate/queue-facts
```

The bounded exporter only reads authenticated Cloudflare/D1 state. It preserves the actual begin-closure source readback, exact closure journals and canonical cohort facts, then rechecks for drift. It refuses public/permissive output directories, existing files, missing journals, changed ownership and unpaused delivery. Keep its `facts.json` private. Neither the verifier nor a JSON flag can authenticate fabricated exports or independently prove operator-observed quiescence; trusted collection and review remain necessary.

Build the private `queue_over_limit` plan using the closed receipt's exact Worker/version and `from`/`to`, with `expectedInvocations: "observed"`. Capture only after ingestion settles, retaining every invocation and error.

```sh
node scripts/gates/collect.mjs --collect --plan /private/gate/queue-plan.json --output-dir /private/gate/queue-capture --queue-loss-facts /private/gate/queue-facts/facts.json
```

The collector preserves the facts' original bytes beside raw telemetry and a derived workload receipt, each addressed by its hash. The gate CLI verifies all three and the sealed artifact before accepting the workload mix. Missing or inconsistent facts preserve raw CPU samples but produce no qualifying receipt. This does not supply the other eight scenarios, quota/control proofs or the complete pilot evidence.

An ambiguous closure mutation or lost result is never automatically replayed. Inspect private intent and durable journals first. If closure fails, separately contain the currently owned cohort using the existing stop and Queue-pause procedures; those actions may invalidate this capture. After successful capture, perform normal owned stop before restoration or a new cohort. A closed window is not permission to reuse reservations or release production.

Avoid a purge-based assertion: targeted purge has no documented deleted-message count or completion endpoint, and a short or empty peek does not prove absence. Whole-Queue purge also exposes `completed` as a string without a documented successful value; never treat an arbitrary nonempty string as confirmation. A clarified server completion contract could make whole purge a simpler alternative, but current tooling must not guess it. See [acknowledgement precedence](https://developers.cloudflare.com/queues/configuration/batching-retries/), [Queue JavaScript APIs](https://developers.cloudflare.com/queues/configuration/javascript-apis/) and [delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/).

## Same-artifact restoration between cohorts

`restore-artifact.mjs` deploys the original sealed staging artifact again, with collection paused. It does not build, apply migrations, provision resources, restore D1, inject provider credentials or change accounting. The original passed release remains unchanged. A separate restoration journal records the exact source release snapshot, artifact and bundle digests, smoke result and new deployed version. Preparation/profile resolution accepts that new version only through an unambiguous passed restoration rooted in the original record.

Run from a fresh trusted checkout of the tested commit, with the pinned dependencies installed and `.cloudflare/output/v1` absent. Supply the original downloaded sealed artifact without rebuilding or resealing it. The command prepares environment metadata in that default prebuilt output directory; it refuses an existing directory rather than overwriting it. Private receipt directories remain outside the checkout. Inject the same protected account inputs as preparation, plus `ACCESS_SERVICE_TOKEN_SECRET` for the mandatory authenticated read smoke checks.

```sh
node scripts/gates/restore-artifact.mjs restore --apply --environment staging --activation /private/gate/start-pilot/result.json --stop /private/gate/stop-pilot/result.json --artifact-dir /private/release/artifact --headroom /private/gate/restoration-headroom.json --restoration-id after-pilot --quiescence-verified --headroom-reviewed --output-dir /private/gate/restore-after-pilot
```

Restoration requires a successful activation receipt and its matching stopped-cohort journal, both pauses, no enabled businesses, no unfinished jobs/scans, no Worker or D1 schedules, inactive recovery and disabled production spending. Quiescence is a new observation that every earlier invocation has ended; the stop receipt alone does not establish it. Use a fresh headroom file with the same closed schema as activation, covering the restoration's D1 inspection and smoke workload. Restoration does not establish later-day capacity for the next cohort.

The command compares the application schema against the sealed migrations and checks the exact applied names in the pinned CLI's `d1_migrations` bookkeeping table. It takes bounded private digests of durable application tables before deployment and requires them to match afterward, excluding only the expected operational pause metadata and this restoration's journal. New or missing migrations, changed schema, altered job outcomes, reservations, caps or prior audit evidence stop the operation. It never repairs those mismatches automatically.

One prebuilt deployment is followed by latest/active version, binding, Free/Access/isolation, authenticated read and durable-data checks. Those checks must finish before the restoration journal can become `passed`. An ambiguous deployment is never replayed. Failure attempts both pauses and retains the private intent and deployment record; inspect them before taking another action. An output-file failure can occur after the verified deployment was journaled, so a missing result file is not permission to repeat it.

The private successful `result.json` includes a `release` object for the next preparation request. Preserve its original `commit`, artifact `runId/runAttempt` and `artifactDigest`, and use the newly read `versionId`. Keep the fixture `runId` unchanged, set the next `stage` and a valid future `scheduledAt`, then prepare and start normally on the eligible UTC day. Neither restoration nor a later date refunds the development allowance. The pilot and oversized cohorts still reserve 862,500 micro-USD together.

Settings changes using `inherit` now verify the newest uploaded version equals the sole 100% active version and compare bindings from that exact version before and after the PATCH. Confirming an unchanged control also verifies its active version identity. Cloudflare's [binding inheritance rules](https://developers.cloudflare.com/workers/observability/errors/#inherit-binding-errors-10057) use the latest upload, which may differ after a version rollback. A mismatch stops the change; this tooling does not force a rollback or adopt an unknown version. The same guard applies to the operational hard switch and recovery lock. If the Worker switch check fails, the pause command still attempts the D1 stop and reports incomplete cleanup; verify both controls before any recovery operation.

### Protected one-time initial staging Queue pause

The fixed **Protected initial staging Queue pause** workflow is manual-only, attempt 1, exact canonical current main and protected main-only staging, serialized with all Cloudflare operations. It accepts no workflow inputs, arbitrary target/command/argument, scheduling or provider credentials. The protected evidence token plus owner-verified private `TALLYMAN_GATE_EVIDENCE_PROOF_PIN` must first pass the independent exact native small-proof run and retained byte/commit verification. Missing, stale, wrong-repository or unverifiable evidence stops before Cloudflare inspection or any mutation.

The private runner reuses staging readiness without requesting analytics: exact active current original passed staging release and same-run successful build/staging/production jobs plus artifact metadata; current hard-off Worker, exact owned Queue/consumer, omitted (not false or malformed) Queue pause field, both paused D1/Worker controls, zero enabled businesses, schedules, unfinished, unknown or unreviewed recovery jobs, zero Cron and healthy/paused authenticated status with zero alerts. Public readiness keeps its existing redacted aggregate unchanged. Only the in-process runner receives the private source digest, version and target/Queue snapshot.

Before the sole restrictive pause PATCH, a branded remote journal independently creates and rereads the exact fixed target intent, rechecks absence of any result, and invokes the runner hook. The hook rechecks actual pinned storage proof and protected source, repeats the private observations and compares exact original source/version/journal and Queue configuration including the durable intent itself. It does not authorize an arbitrary retry. Existing Queue and Worker prelude checks repeat immediately before PATCH. A successful effect must read back an explicit true, unchanged Queue/consumer and Worker/controls, and independently retain the exact durable linked result; even if GitHub main later moves, the verified effect result is not discarded solely for that reason. An ambiguous write or readback stops and retains prior intent; never select a new path/run to replay. There is no public artifact, provider call, or activation. Local temporary copies are disposable; private remote records are authoritative.

Passing this one phase establishes only verified paused delivery with durable evidence. Fresh owner-reviewed quiescence and the applicable risk-managed capacity review, actual fixture/loss/repair/retention/CPU evidence, and provider calibration and activation remain separate held gates. Do not dispatch until the actual small proof and its independently verified pin exist, this source and native same-run original paused release are accepted, and the explicit one-time owner operation context is confirmed.

### Fixture fetch workload observations
Staging fixture Worker fetches that pass existing authentication emit a fixed
categorical observation, with no URL, identifiers, payload or credential
material. Local and production do not emit this observation. Returned D1
metadata is summed only from explicitly successful SELECT results; unknown, malformed or failed metadata
stays unknown, never zero. Asset binding completion and cache header category
are separate observations, not proof of a physical cache or origin hit.
The first handled event marker is module-instance state, not a platform cold
start signal. The staging-only cached JOSE resolver uses its supported
custom fetch hook to forward the existing request without changing its
timeout, options or response. The categorical `remoteJwks` field records an
observed HTTP 200 response, attempted without 200, no observed retrieval,
ambiguous concurrent authentication, or no instrumentation. An HTTP 200 is
not proof of physical network access, cold Worker/platform state, or a cold
origin cache. Overlap deliberately disqualifies per-request attribution,
including the pinned JOSE Worker branch that may start independent overlapping
fetches instead of using Node's shared pending fetch. A future retained
workload reader must require the exact categorical field on schemaVersion 1
events from this source: absence in older records is not `not_observed` or
retrieval evidence and must never qualify cold-auth acceptance.
Production/local and injected test keys do not use this instrumentation.
Unauthenticated requests still do not emit workload observations or change
responses. Genuine cold-start evidence and deployed workload acceptance
remain separate. The separate [private Fetch workload proof](FETCH-WORKLOAD-PROOF.md) re-derives categorical observations from all captured native invocations, without establishing actual provenance or accepting a scenario. Grid and history candidates are distinct.

### Staging Queue API observations

Each staging fixture queue/scheduled handler has a separate request-local
`tallyman_queue_api_observation` schemaVersion 1 record. The existing
scheduled and consumer workload record schemas and operation ordering are
unchanged. Received count is observed from the consumer batch only (null for
scheduled or unobserved). Every actual consumer ack/retry call increments
attempted immediately before the call, returned immediately after normal
synchronous return, and without-return is the difference. This includes
extra deliveries, recovery-locked/expired batches, suppressed/lost-hint
acknowledgements and existing retry fallback. None of these returns is
a remote acknowledgement receipt.

The sole existing dispatcher sendBatch records one attempted API call and
actual argument message count after its existing guard. A resolved promise
increments resolved call and submitted-message counts only; a throw/rejection
is ambiguous and does not qualify completed publication or cause a new
retry. Existing counted publication intents and all paid and recovery guards
remain authoritative. A resolved call does not prove individual delivery or
remote billable operations, even when later D1 bookkeeping fails or expiry
interrupts it. No new provider, Queue operation or D1 metadata is inferred.

The diagnostic emits at handler return or throw without changing the
exception or prior workload event, never in production/local. Handler
return means only JavaScript returned, not a native platform success.
The record contains fixed categorical fields and counts, no message body,
identifier, token, error text, or account-wide proof. Native request
correlation, complete Queue/account usage, actual billable operations,
remote acknowledgement and acceptance remain unevaluated.

### Practical representative pilot preparation

See the [practical protected pilot plan](../../docs/design/practical-staged-pilot.md).
The isolated Workerd/D1 `near_limit` 245 fixture supplies a conservative local
forecast basis only. The fixed protected pilot capacity preparation workflow
is a no-Cloudflare-mutation current plan producer for independent private
review, not an admitted fixture operation. Actual one-shot held admission,
source/custody, safe stop and subsequent phase execution remain separate.
