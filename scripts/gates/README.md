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
