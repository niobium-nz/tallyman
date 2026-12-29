# Private deployed Free gate

This prepares #11; it does not establish a deployed pass or close the issue. Run `node --test tests/gates/*.test.mjs`. Fixtures explicitly use `origin: synthetic_test` and cannot pass deployed provenance. The canonical closed schema is `contract.mjs`; `evidence.schema.json` is its tested export.

Keep all evidence outside this public checkout, directories mode 0700 and files mode 0600. Never publish raw logs, identities, account metadata or private reports. The CLI rejects repository paths, permissive files, unknown/missing metrics and altered proofs.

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

Include cold execution where reproducible and document limitations. Each scenario records `workload.maximumInvocations`, `partialInvocations` and `idleInvocations`, summing to its complete telemetry count. Scheduled scenarios must include measured maximum work and disclose the actual mix; the design requires 100 representative invocations, not 100 newly admitted full batches. The private workload proof must map each invocation ID to its actual work and support those counts. Idle ticks never count as maximum-work measurements. Fetch and queue scenarios require the labelled workload for every sample. All samples, including idle ticks and failures, remain subject to the CPU gate. Review the workload distribution alongside the raw proof; a count or hash alone is not evidence of maximum work. Staging `FIXTURE_SCENARIO=ranked`, `near_limit`, `oversized` exercise the real adapter. Fixture generation adds conservative CPU overhead. No provider credentials, paid calls, budget bypasses or changed executable bytes are permitted. This collector does not trigger work, reset data or change configuration.

Also require a complete 245-job fixture run, zero unknown/failed/duplicate attempts or external provider calls, dispatch batch 25, queue batch 1 and concurrency at most 2. Every control in `CHECKS` must pass with proof: owner/machine auth, invalid identities, protected assets, alternate hosts, isolation, pause, external recovery lock, restored daily/budget caps and no paid replay.

## Precision

Workers Logs floors durations to whole milliseconds. CPU 0 is valid below 1 ms; 9 proves below 10 ms; 10 cannot distinguish 10 from 10.9 ms. The `floor-ms` contract accepts integer CPU below 10 and rejects that uncertain boundary, larger values, CPU-limit failures and unexpected outcomes. This is precision handling, not a voluntary percentile budget. Better precision requires supported platform evidence and a reviewed contract change. Local timers do not qualify. HTTP API p95 above five seconds is advisory only.

## Capture real telemetry

Supply protected `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` environment values. The query endpoint documents **Observability Write** or **Workers Observability Write** permission despite being read-only. Restrict it to the approved account. A private plan has `schemaVersion: 1` and `scenarios`, each containing exactly `id`, `workerName`, `versionId`, `from`, `to`, `expectedInvocations`. Use actual staging version IDs, finished Unix-millisecond intervals within seven days and actual harness counts. Isolate scenarios and allow ingestion to settle.

```sh
umask 077
node scripts/gates/collect.mjs --collect --plan /private/gate/plan.json --output-dir /private/gate/capture
```

Only `POST /accounts/{account_id}/workers/observability/telemetry/query` is called, with `dry: true`: a real query without saving it. Exact Worker/version/handler filters never filter CPU or outcome. Limits are five pages of 2,000 events/scenario, 30 seconds/request, 8 MiB/response and 32 MiB/scenario. Stable totals, unique cursors, all expected invocations and untruncated metrics are required. No automatic retries. Capture again into a new directory after fixing failures; never omit failed samples.

Private outputs are raw `proofs/<sha256>.json` and partial `telemetry.json`. They cannot pass alone. Add actual deployment, workload, cold-state, operation, completion, control and quota proofs. Evaluation re-derives samples from hash-verified raw captures, rejecting changed CPU values and omitted failures.

For current `cf` 1.4.0 discovery, run `cf cli search "query Workers observability invocation CPU logs"`, then `cf o11y telemetry query --help`. The command accepts `--body`, `--view events`, timeframe bounds, `--limit` up to 2,000, `--offset` and `--offset-direction next`. `--preview` executes server-side `dry: true`; `--dry-run` supplies no measurement. Prefer the collector to private JSON in shell arguments. The Cloudflare plugin can execute this same query after schema inspection using the explicitly approved account connection.

Current response shape is `result.events.events`, total `result.events.count`, classifier `$metadata.type=cf-worker-event`, timing/outcome/version under `$workers`. UI docs also mention `$cloudflare.$metadata.type`; the collector uses the documented API shape and fails on missing fields.

## Quotas and review

All `QUOTAS` entries require actual Cloudflare source, scope, observation window, measured usage and planned additional usage. Daily windows start at current UTC midnight; observations/window ends must be within one hour. Storage/seats use current inventory. Missing metrics are unknown, never zero.

Checked account limits: 100,000 requests/day, 10,000 Queue operations/day, 5 million D1 reads/day, 100,000 writes/day, 500 million log bytes/day, 5 GiB D1 storage, 10 databases, 50 Access seats. Application stops: 7,500 Queue operations, 2.5 million reads, 50,000 writes/day and 350 MB (350,000,000 bytes)/database. Forecasts must leave positive headroom. Queue forecast requires `245 * 3 * 10 = 7,350` retry/repair operations plus measured usage; benchmark consumption may require a later UTC window. D1 forecasts use measured amplification, not the design's estimated 30-60 writes/job.

Use supported dashboard/Analytics/GraphQL usage datasets, preserving UTC window, scope and sampling limitations. Adaptive invocation percentiles do not replace individual CPU observations. Actual D1 `meta.rows_read`/`rows_written` and Queue counters/usage support operation totals. No paid Logpush, Tail Worker, R2 or extra infrastructure is required.

Proofs are private JSON whose exact bytes match their filename/hash. The CLI verifies permissions, hashes and reference coverage; telemetry additionally has a raw-capture verifier. Other proof assertions require trusted operator review. A JSON flag/hash does not prove workload semantics or deployed provenance. Never accept generated or pull-request-provided test evidence as deployment evidence.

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
| `schemaVersion`, `environment` | `1`, `"staging"` |
| `startAt` | Proposed first work time from now through the next 24 hours |
| `ledger.observedAt` | Current ledger read time, no more than one hour old |
| `ledger.developmentReservedMicrousd` | Cumulative held development reservations across every month, including recovery offsets |
| `ledger.monthly` | Array of `{month, capMicrousd, reservedMicrousd}` for each planned Auckland admission month; preserve any tighter cap |
| `ledger.utcDayStart`, `ledger.paidAttemptsToday` | Current UTC midnight and distinct paid-intent count, including recovery evidence |
| `usage` | Array of current Cloudflare quota observations or explicit unknown entries; `[]` means all are unknown |

Each usage entry identifies an existing `QUOTAS` key from `contract.mjs`. An unavailable metric is exactly `{ "id": "account_d1_rows_read", "status": "unknown" }`. A known entry has exactly `id`, `status: "known"`, the matching `scope`, `source: "cloudflare"`, `observedAt`, `windowStart`, `windowEnd`, `used`, and `plannedAdditional`. Counts must be nonnegative integers. Daily windows start at current UTC midnight; observations and window ends must be fresh within one hour. Include the expected remaining benchmark workload in the supplied forecast. The planner checks the supplied values but cannot verify their provenance or derive unmeasured D1 amplification.

The reset-free proposal uses **345 new synthetic intents, reserving 862,500 micro-USD** under the existing cumulative USD 1 development guard and monthly application guard. It refuses insufficient remaining reservations. It does not raise caps, refund old work or treat a new month as a new development allowance:

- The successful 245-job pilot uses one `near_limit` fixture profile for the whole run. That profile contains 100 synthetic result items. Its first and second disjoint 100-invocation cohorts cover `queue_results_100` and `queue_near_limit`; 45 further successes finish the pilot. No invocation is counted twice, and no binding/version change is needed within its scheduled observation window.
- Two separate oversized fixture scans contain 81 and 19 jobs. The 9 x 9 scan has **one keyword**, and supplies the maximum-grid read with honestly reported unknown quality. It is not represented as an additional successful full-grid measurement.
- The complete pilot is allocated to a UTC day with capacity for all 245 intents. Existing intents or a late start defer it. The oversized scans use a later UTC day. Future-day usage is explicitly unobserved and requires readback before dispatch.
- Two separate quarter-hour windows each contain 100 representative scheduled invocations: dispatch, then repair. Both require an actual observed maximum batch of 25, with per-invocation workload counts. These are not claims of 100 full batches. Real unpaid claims from the oversized cohort can expire to measure claim recovery. Lost-message republication is a separate check that needs genuine prior publication evidence, a controlled delivery interruption, and the four-publication bound. Never invent old timestamps or publication audit rows to label fresh jobs as repair.
- After those windows, 100 operations-only invocations occupy an isolated 100-hour window on `45 * * * *`. The combined proposal is about 151 hours, within the seven-day evidence window. Do not leave the dispatcher trigger active in that operations capture window. Inclusive telemetry upper bounds end one millisecond before the next window so boundary ticks are not counted twice.

The staging preparation tool below seeds these arbitrary-time fixtures with the normal schema, immutable accounting and budget guards, starting jobs pending and businesses disabled. The current weekly admission requires Wednesday noon and calibration accepts at most three points; neither is the setup path for this plan. The planner itself executes nothing. Fixture activation, profile changes, repair setup and the capture runner remain separate implementation work. Pause and drain before the later oversized profile change, keep executable bytes unchanged, and record real version readback and actual capture intervals. Respect normal 24-hour scan deadlines; planned timing is not a guarantee of completion. Do not enable future-dated fixtures early: the dispatcher currently checks their deadline, rather than waiting for their scheduled time.

The nominal 1,035 Queue operations are only a lower bound for 345 writes/reads/deletes. Repair/delivery overhead and D1 usage remain unmeasured. Missing or stale observations remain unknown. A supplied quota deficit produces `blocked_headroom` and exit 1; otherwise exit 0 means only that a proposal file was created. No output claims a passed measurement gate, future account capacity, or execution authorization. Re-read budgets, daily attempts and account headroom before each eventual work window.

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

Preparation does not establish queue drain, CPU, quota headroom, parser success or a passed measurement gate. The later runner must verify profile/version before enabling eligible businesses, keep D1 paused until its final activation check, and recheck daily capacity/account usage. It must demonstrate actual repair and representative retention workloads. Audit cleanup alone does not measure terminal-job retention. Live execution and evidence remain outstanding under #11.
