# Cost model and Free-tier operating envelope

Status: approved design with owner decisions incorporated on **2026-12-29**. Prices and limits were checked against the official sources below on that date. Free eligibility is owner-confirmed; the selected account's observed plan and usage are recorded in [the capacity review](account-capacity.md). Usage is time-sensitive, and missing metrics are not zero usage. Deployed CPU measurements, paid provider results and provider billing settings remain unverified. All currency is USD, excluding taxes and currency conversion.

The pilot targets **$0 incremental Cloudflare charges** using Workers Free, D1 Free, Queues Free, Static Assets, and Access Free. DataForSEO is a separate paid service. Free feasibility is conditional on unused account allowances and measured CPU: low monthly request volume does not establish that a handler fits the 10 ms execution budget.

## Pilot workload and provider cost

The pilot is one business, five keywords, and a 7 x 7 grid, scanned weekly. Each point-keyword pair is one logical job:

```text
49 points x 5 keywords                    = 245 jobs/scan
245 x 52                                 = 12,740 jobs/year
245 x 52 / 12                            = 1,061.67 jobs/average month
245 x 5                                  = 1,225 jobs/five-scan month
```

DataForSEO Google Maps **Live Advanced** is the initial adapter because a single request returns the result. Standard normal priority costs less but adds provider task submission, polling, retrieval, and recovery states. The annualized saving is about $1.49/month for one business; operational simplicity takes priority initially.

| Provider mode | Base price/job | One weekly scan | Average month, 52/12 scans | Five-scan month |
| --- | ---: | ---: | ---: | ---: |
| Live, selected | $0.0020 | $0.490 | $2.123 | $2.450 |
| Standard normal priority, future alternative | $0.0006 | $0.147 | $0.637 | $0.735 |
| Standard priority queue | $0.0012 | $0.294 | $1.274 | $1.470 |

The approved request uses `depth: 100`, which is one up-to-100-results billing unit. Requesting depth 20 does not lower this base price. Only organic ranks 1-20 are scored; the parser may use the remaining results to establish that the target is outside the top 20. Requests above depth 100 increase billed units, and pixel rectangles double cost, so neither is enabled. Raw responses and competitor listings are discarded after parsing; only minimal tracked-business measurements and provenance are retained. The provider's historical minimum top-up and trial-credit claims from the prior investigation were not reverified here and are not part of this forecast.

### Admission budget and charge uncertainty

Application admission budget: **$5/month**, stored as `5_000_000` integer micro-USD. Reserve **$0.0025/job** (`2_500` micro-USD), providing a 25% margin over the currently published Live base price. Keep estimated reservations and actual reported costs as separate fields. A normal 245-job scan reserves $0.6125; five scans reserve $3.0625. The $5 budget permits at most 2,000 reservations at this rate, including calibration, manually approved new attempts, and unresolved outcomes. It is sufficient for the proposed single business, not a general multi-business entitlement.

Reserve budget and record the dispatch marker before any provider call. The first automatic dispatch uses the held reservation; redelivery of that job does not authorize a second paid call. A timeout, lost response, crash after dispatch, or uncertain provider status remains `unknown` with its reservation held. Reconciliation does not prove nonacceptance merely because no task was found. Any new paid attempt requires an explicit operator decision and a new reservation. Queue retries and outbox repair retry delivery or persistence, not unknown paid submissions.

The owner separately set a **$1 provider development envelope** and a **$20/month production provider limit**, with the production limit applicable only after production release. The reset period and enforcement of the development provider setting have not been verified. Therefore the application also enforces a **cumulative $1 development-phase admission guard**, across all development months, using the same $0.0025/job reservation. This allows at most 400 development reservations, including calibration, unknown outcomes and replacement attempts. A month rollover does not replenish this phase allowance. Both the phase guard and the $5 monthly application limit must allow an admission; the stricter remaining capacity governs. Production release requires an explicit phase transition and provider-setting verification. The $20 production provider ceiling does not automatically raise the application's $5 monthly ceiling or its 245-attempt daily cap.

This ledger is an **application admission control, not a guaranteed vendor charge cap**. It cannot roll back a remote charge, prevent another application using the credentials, or anticipate an unapproved price change. Configure DataForSEO's endpoint/API daily cost limit and duplicate limits, avoid automatic balance top-up for the pilot, and compare actual provider billing with the ledger. Unexpected returned cost above $0.0025 pauses further admission until reviewed. Never solve a provider duplicate/cost-limit error by changing the request to evade it.

The application's budget month is the planned local schedule date's month. An admitted scan keeps that reservation when its requests cross UTC midnight or a month boundary. The provider's actual invoice-month total can therefore differ from the logical scan-month total; reconcile using charge timestamps. Provider-side daily limits remain independent.

## Dispatch capacity and completion time

Production has `*/15 * * * *` for dispatch and a separate operations-only `45 * * * *` trigger for bounded hourly maintenance. This is 96 dispatch plus 24 operations invocations per day; neither trigger is activated before deployed validation. Each tick admits/publishes at most **25 approved jobs**, including bounded repair work within the dispatch allowance. A 245-job scan needs ten ticks, so allow **about 2.5 hours to publish it**. An immediate first tick can shorten that to about 2 hours 15 minutes; late triggers, repair work, and queue/provider delays can lengthen it. This is a capacity estimate, not a punctuality guarantee. Alert if the scan remains unfinished after six hours.

The Queue consumer uses **batch size one and maximum concurrency two**. Each invocation performs at most one provider operation. The configuration bounds per-invocation work and peak provider load; it does not increase the Free CPU limit. Do not move all 245 searches or all historical aggregation into one scheduled invocation.

## Cloudflare limits and operating margins

Allowances are shared with other applications in the same account. Production and fixture-only staging consume resources from those same pools. Review the target account before enabling collection.

| Service | Verified Free limit | Pilot use and consequence |
| --- | --- | --- |
| Workers | 100,000 requests/day; 10 ms HTTP and Cron CPU; 128 MB/isolate | 120 scheduled invocations/day across dispatch and maintenance plus bounded API/queue traffic is small. Authentication and parsing can still exceed CPU. |
| Worker subrequests | 50 external/invocation; 1,000 internal-service subrequests | One external provider request/job; keep database work and authentication bounded. Redirects count. |
| Cron | 5 triggers/account; UTC execution | Two recurring triggers separate scheduling/repair from hourly maintenance. Local Wednesday noon requires timezone-aware due-time calculation for Auckland daylight saving. |
| Cron/Queue duration | 15-minute wall-clock limit/invocation | Waiting on I/O is not CPU, but long wall time cannot compensate for excess CPU. |
| Queues | 10,000 operations/day; fixed 24-hour retention | 245 jobs normally use about 735 operations. D1 must retain recoverable state when queued messages expire. |
| Queue payload/batches | 128 KB/message; producer batch at most 100 messages or 256 KB | Send IDs and version identifiers only. Application dispatch cap is the smaller limit of 25 jobs. |
| D1 daily usage | 5 million rows read; 100,000 rows written | Index lookups; no full-history reads per dashboard request. Count indexes, state changes, and deletion writes. |
| D1 storage | **500 MB/database**, 5 GB/account, at most 10 databases | The earlier 5 GB estimate was account-wide. One production database cannot use that full allowance. |
| D1 query constraints | 100 bound parameters/statement; 100 KB SQL; 30-second SQL limit; 1,000 calls/invocation | Chunk multi-row statements. `db.batch()` is one call against the invocation call limit, but each statement retains its own constraints. |
| D1 recovery | Time Travel retains seven days on Free | Useful recent recovery, not an independent or long-term backup. |
| Static Assets | Asset requests free/unlimited; no additional storage charge; 20,000 files/version | Client-rendered dashboard avoids SSR. Worker-first routes invoke Worker code and consume its allowance. |
| Access | Up to 50 users on Zero Trust Free | Fits a small internal team. Free setup still requires billing/payment details. |
| Logs/Observability | 0.5 GB ingestion/day and seven-day retention | Shared account allowance, effective December 1, 2026. New ingestion stops at the limit. Durable job state belongs in D1. |

Queue docs say consumers share Workers plan CPU limits, while also describing a generic 30-second default and configurable Paid limit. This design conservatively budgets **10 ms for the Free consumer** and requires actual deployed verification; it does not assume that generic wording grants Free consumers 30 seconds.

### Queue retry and repair allowance

A message below 64 KB normally costs one write, one read, and one delete. Baseline scan usage is `245 x 3 = 735` operations. Plan a **10x delivery/repair stress allowance of 7,350 operations** on a scan day, leaving 2,650 below the platform limit before other account usage. This is a capacity scenario, not an instruction to retry every job ten times. Retries add reads; newly published repair copies also add writes/deletes; dead-letter writes consume operations too.

A local guard must account for publications, deliveries, retries, and repair attempts and stop creating additional work before the configured envelope is exhausted. Metrics can lag and provider retries may already be in flight, so this is a conservative operational guard rather than an exact platform counter. No infinite repair loops. Preserve pending work in D1 if dispatch is paused. Because Free retention is 24 hours, an empty Queue does not prove that all jobs completed.

### Proposed local exceptional-delivery accounting hardening (source design only)

This corrects an existing conservative **application estimate**, not the
account-wide measurement or a platform cap guarantee. The accepted
[risk-managed Free capacity](free-capacity-acceptance.md) criterion retains
this distinct local conservative envelope; incomplete external telemetry
does not excuse known local pressure or permit unbounded new work.
`dispatchPending` reserves three estimated operations before each owned
publication, and `reserveDeliveryOperations` conditionally records two
estimated operations for a valid first delivery. However, a delivered
message has already incurred the platform read before that reservation.
The ordinary consumer acknowledges invalid first messages and
budget-refused valid deliveries without any local debit, and requests a
retry for extra messages in a drifted batch without local debit. A
refused debit must not become a provider or replay admission. The existing
`reserveDeliveryOperations` also returns null for a false/malformed
acknowledgement, so this design must distinguish a successfully confirmed
zero-row reservation refusal from an uncertain write response before
classifying an exceptional delivery, rather than potentially debit twice. The
external recovery/expired-benchmark ack-only exits intentionally avoid
D1 writes: never alter those exits merely to count operations.

The [queue limits](https://developers.cloudflare.com/queues/platform/limits/)
allow 128 KB per message including internal metadata, at most 100
messages per consumer batch. [Queue pricing](https://developers.cloudflare.com/queues/platform/pricing/)
counts each read/delete per 64 KB chunk (decimal KB); a retry counts
another read. The normal owned message shape is small, but already
received unbound/exceptional messages' original byte size is unknown.
Use **four estimated operations per exceptional received message**
(two chunks, conservative read plus delete) rather than infer the
size from parsed content. This is an intentionally conservative local
charge for that observed delivery, not proof of the actual costs; later
retries, unobserved deliveries, midnight boundaries, unrecorded external
producers and physical persistence remain separate risks.

Propose a narrow aggregate-only `queue_unreserved_delivery` audit event,
fixed subject `queue-accounting`, generated local UUID, exact
`{estimatedOps,receivedMessages,reason}` with positive safe integer
count 1..100, estimate exactly four times count, reason one of
`extra_batch`, `invalid_message`, `delivery_budget`. No body, message
ID, customer/job/scan identifier, external API response or raw payload
may be retained. Use at most one extra-batch aggregate debit and one
first-message exceptional debit per invocation, no per-message loop
of database writes. An impossible unbounded/invalid batch count is not
converted to an invented debit or admitted as normal first-message work.
No change to configured native batch/retry limits. A debit is a best-effort accounting of an already
received operation, so it does not enforce the 7,500 threshold on the
insert itself; a count already consumed may legitimately push the
estimate beyond the threshold. Both existing publication and delivery
reservations and the operations warning/stop query must use the same
closed SQL event-type set of three fixed literals (no caller names); existing normal `queue_publication`
(+3) and `queue_delivery` (+2, per-job/publication link and exact
existing role) remain unchanged. No new table, quota/threshold increase,
measured-source label, activation, payment, recovery or capture route.
Keep the new aggregate event in the same bounded 90-day cleanup class,
never remove a current-day debit to make space for work. The existing
workload evidence reader must not accept it as a normal linked delivery
or reinterpret an anomalous run as successful.

The new insert is conditional on `recovery_control.active=0` in the
same statement and attempted only after the existing external lock and
actual benchmark expiry checks, using the existing supplied operation
clock for the UTC-day estimate. Preserve the existing early ack-only
path without additional read/write when recovery/expiry is present;
require no new paid work or accounting writes after observed expiry.
Keep normal delivery reservation semantics and its exact evidence
recording, adding an atomic inactive-recovery guard to prevent a stale
external-binding observation from allowing that accounting write during
an active database barrier. Require `success === true` and exact safe
`meta.changes` 0 or 1; only confirmed 0 yields ordinary refusal/null.
Any thrown/failed/malformed acknowledgement is unconfirmed, not a null
proof; return a categorical error through the existing bounded consumer
retry/containment path without another debit. No recovery-lock removal
or bypass.

For a drifted batch, try the bounded extra-message aggregate debit once
before the existing extra retry loop; recheck actual benchmark expiry
before further Queue calls, and if expired acknowledge the still-unhandled
messages only. On missing/failed/ambiguous aggregate debit, preserve
existing extra deferral, but do not allow first-message paid work:
acknowledge it with a fixed incomplete accounting reason without
replaying the failed accounting write. For an invalid first message,
try one bounded debit then keep the existing poison-message ack even
if the write fails; never retry poison due to a new accounting failure.
For a definitely budget-refused first delivery (normal reservation
returns null), try one debit then keep existing ack/no-provider behavior. The same
atomic inactive-recovery predicate may legitimately cause both confirmed
zero-row results; no actual accounting write or paid work follows.
An ambiguous/failed normal reservation keeps its existing failure path,
no blind replay of that reservation or invented debit certainty.
The helper catches its own write errors and returns only a boolean;
no raw error or extra network path. Recheck existing deadline after
new awaits, no new retries of a failed debit and no claimed complete
ledger if a D1 write fails or a bound is unavailable. A provider attempt
still requires the existing successful normal reservation, valid job,
claim, persistence and paid-intent guards. Normal valid batch-size-one
admission has no extra query; only exceptional paths add bounded work.

Fictional test obligations: known invalid/oversized unknown-shape and
extra-message deliveries debit the conservative amount and contribute
to both shared admission and operations stop/warning; definitely
refused valid delivery records consumed estimate while leaving its job
pending and never calls provider. Demonstrate no duplicate normal
delivery charge, no raw data, strict count bounds, no new work after
failed/ambiguous extra debit, unconfirmed normal acknowledgement
(including false or malformed `meta.changes` with hypothetical commit)
without another debit; invalid ack remains unchanged on write failure. Recovery lock, active D1 barrier and expired benchmark
paths must not write new accounting or permit provider work; expiry
after debit must not introduce retries. Preserve existing normal and
lost-hint/duplicate/recovery/capture fixture behavior, including
unqualified anomalous gate results and exact old receipt shapes.
Check retention only removes old eligible debits; ordinary CPU and
D1/Queue operational acceptance remain separately unqualified. Reviewed
candidate source includes the existing qualified post-closure Queue facts read's fixed same-snapshot, index-backed presence check for any
`queue_unreserved_delivery` from the exact owned activation start through
its durable closure-completion second, inclusive. This is not an additional
request or raw event export; a known unlinked aggregate refuses qualification
at either readback. Existing safe owned pause/closure reads are unaffected,
so an anomaly does not prevent containment. The existing supplied workload
verifier refuses nonnormal audit event types and anomalous/incomplete or
wrong-sized invocation records; the separate pilot candidate requires all
245 exact successful batch-one records. Its future actual evidence producer
must also retain known aggregate anomaly evidence for that precise pilot
window rather than assume absence from linked jobs. No new producer or
actual gate, acquisition, delivery, external service or release follows.
The exact source and tests require independent review.

### Database write and storage estimates

Use **30-60 billed row writes per logical job** as an initial engineering estimate, including job state transitions, observation/accounting records, and index write amplification. This is unmeasured until implementation; inspect D1 `rows_written` metadata with the actual schema. For 245 jobs, this gives **7,350-14,700 writes/scan**, plus planning, repairs, retention deletion, and normal administration. Indexes reduce read costs but add written rows whenever indexed values change. The 10x Queue contingency must not be mistaken for permission to multiply all D1 writes by ten: that would exceed the Free write limit at the upper estimate.

Budget **2 KiB per retained logical job**, including its observation, essential metadata, and an allowance for indexes, as a provisional storage estimate. At 13 months of weekly observations:

```text
245 x 52 / 12 x 13 x 2 KiB = about 27 MiB/business
```

Actual calendar boundaries can contain an additional weekly scan. Measure physical database size with representative fixtures; wide metadata and indexes can invalidate the estimate. Keep provider payloads out of D1. After the approved 13-month retention window, delete observations and verbose delivery/attempt details in bounded batches. Compact completed job/budget records to the minimum tombstone and accounting data needed for duplicate suppression, retained history, and reconciliation. Never remove unresolved dispatch evidence merely to meet a storage forecast. Compaction is maintenance work and consumes write allowance.

## Scale implications

This table assumes businesses scan on the same day and use the same 245-job weekly configuration. It is a planning comparison, not an approved expansion.

| Businesses | Jobs/scan day | Live average monthly cost | Normal Queue operations/day | Estimated D1 writes/day, 30-60/job | Estimated retained storage, 13 months |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 245 | $2.12 | 735 | 7,350-14,700 | 27 MiB |
| 2 | 490 | $4.25 | 1,470 | 14,700-29,400 | 54 MiB |
| 5 | 1,225 | $10.62 | 3,675 | 36,750-73,500 | 135 MiB |
| 10 | 2,450 | $21.23 | 7,350 | 73,500-147,000 | 270 MiB |
| 20 | 4,900 | $42.47 | 14,700 | 147,000-294,000 | 539 MiB |

Ten businesses can exceed the daily D1 write allowance even though normal Queue usage fits; twenty exceed both normal Queue usage and the estimated single-database capacity. Staggering days can reduce daily pressure but does not fix storage, CPU, or provider spend. The selected dispatch rate also makes a ten-business scan take roughly 24.5 hours to publish, so expansion requires a fresh schedule and capacity review. The one-business $5 budget must not be silently increased.

## Release gates and stop thresholds

**Accepted capacity-criterion update (2 January 2027 NZDT):** use the [risk-managed Free-tier review](free-capacity-acceptance.md) for [#11](https://github.com/niobium-nz/tallyman/issues/11) rather than require complete measured daily account usage. Verify intended actual Free plans, keep existing limits and conservative forecasts, use latest available UTC-day usage with explicit partial/unknown quality, refuse known pressure, and prove representative deployed load and bounded quota/rate-limit deferral. Incomplete telemetry alone does not fail the capacity criterion and does not establish guaranteed shared-account headroom. All CPU, recovery, auth, paid-intent and downstream gates remain.

These approved operating thresholds sit below platform limits and must be reduced if the account's other applications consume the margin:

| Signal | Action |
| --- | --- |
| Deployed handler CPU | Before activation, measure cold/warm authentication, maximum accepted provider payload, scan planning, repair, and export paths. The platform's 10 ms Free CPU limit still applies; require zero CPU-limit terminations in representative deployed runs. There is no additional voluntary CPU-percentile gate. Local timing alone is insufficient. |
| HTTP response latency | Use p95 at or below five seconds as an advisory dashboard/API target at pilot load. Slower responses prompt review rather than independently blocking release; this wall-time target does not change the CPU limit. |
| Repeated CPU-limit termination | Pause collection immediately, preserve the job ledger, and inspect the hot path. No automatic plan upgrade or blind resubmission. |
| Per-run and daily provider admission | Default at most 245 jobs/run and 245 new paid attempts/day. Calibration and extra attempts share the cap; an operator must explicitly revise the reviewed scope. |
| Monthly reservations | Warn at $4; refuse admissions that would exceed $5. Unknown reservations remain included. |
| Development-phase reservations | Refuse admissions that would exceed the cumulative $1 phase ceiling, even if monthly capacity remains. No automatic monthly reset or transition to production. |
| Queue usage estimate | Warn at 5,000 operations/day; stop new publications and repairs at 7,500, or earlier for account-wide pressure. Existing deliveries can still consume operations. |
| D1 row use | Warn at 25,000 writes/day or 1 million reads/day attributable to Tallyman; pause new collection at 50,000 writes or 2.5 million reads. Preserve capacity for completion and diagnosis; never make a new paid call while persistence is unavailable. |
| Database storage | Warn at 250 MB physical size; pause new scan admission at 350 MB pending retention/capacity review. Do not wait for the 500 MB hard limit. |
| Worker traffic | Warn at 10,000 dynamic invocations/day for the pilot; investigate abnormal traffic and reduce admission before account-wide usage approaches its limit. |
| Logs | Keep structured events small and omit provider payloads, tokens, and credentials. Warn at 50 MB/day attributable to Tallyman; sample normal diagnostics while preserving durable errors in D1. |
| Work age | Alert on dispatcher heartbeat older than one hour, incomplete scan after six hours, or any ambiguous paid outcome. By 24 hours, inspect D1 recovery state regardless of Queue depth. |

Traffic/read pressure can come from dashboard access, not just scans. APIs enforce bounded pages, time ranges, and export sizes. Monitoring gauges may be delayed; verify application limits against Cloudflare account usage before increasing workload. A quota outage should show stale-data status and stop collection rather than spend on results that cannot be persisted.

## Costs outside the Cloudflare baseline

- **Domain:** use **`tallyman.niobium.co.nz`** on the existing zone. No new domain purchase is required; the zone retains its existing renewal cost. `workers.dev` is not the deployment baseline.
- **Map:** a coordinate grid/table has no tile service dependency. OSM interactive tiles can serve a small private audience under their policy but are best-effort, not an unlimited commercial hosting promise. A licensed tile provider may become an additional cost. Map viewing never invokes the ranking provider.
- **Backup:** D1's seven-day Time Travel is included. The owner does not require independent backups: no R2 subscription, export schedule or external backup destination is in scope. Account/database loss therefore has no guaranteed recovery point. Public repository artifacts must not contain database exports.
- **CI/CD:** prefer standard GitHub-hosted Linux runners and small artifacts. Public repository standard-runner CI can be free; repository visibility, larger runners, retained artifacts, or future GitHub terms can change this. Deployments must not create paid provider searches.
- **Maintenance:** target a short post-scan review during calibration, then roughly 15 minutes monthly for usage/dependencies plus quarterly restore rehearsal. This is a planning target, not a service guarantee. Provider changes and Free-tier incidents can require more work.

## Sources

All checked **2026-12-29**. Recheck prices, limits, and available account allowance before implementation activation and any scale increase.

1. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [pricing](https://developers.cloudflare.com/workers/platform/pricing/).
2. [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/), [limits](https://developers.cloudflare.com/queues/platform/limits/), and [batching/retries](https://developers.cloudflare.com/queues/configuration/batching-retries/).
3. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and [limits](https://developers.cloudflare.com/d1/platform/limits/).
4. [Static Assets billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) and [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).
5. [Workers Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), [Zero Trust setup](https://developers.cloudflare.com/cloudflare-one/setup/), and [Free 50-user confirmation](https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/).
6. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and [current Observability pricing](https://developers.cloudflare.com/observability/pricing/).
7. [DataForSEO Google Maps pricing](https://dataforseo.com/pricing/serp/google-maps-serp-api), [Live Advanced contract](https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/), and [provider error/cost-limit codes](https://docs.dataforseo.com/v3/appendix/errors/).
8. [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/) and [attribution](https://www.openstreetmap.org/copyright).
