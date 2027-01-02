# Account capacity review

Read-only review on 2026-12-29, approximately 10:55-11:00 UTC, through the explicitly selected project connection. This public summary excludes account identity, account/zone IDs, login allowlist and unrelated resource names. It is a snapshot, not reserved capacity; repeat the check immediately before provisioning and activation.

| Signal | Observed result | Implication |
| --- | --- | --- |
| Intended domain | `niobium.co.nz` is active; zone reports Free Website | Correct zone is available. A zone plan alone does not prove the Workers plan. |
| Workers plan | Observability limit endpoint reports `plan=free`, normal ingestion, sample rate 1 | Confirms the account-level Free signal; owner also confirmed eligibility. |
| Workers requests | 379 requests and 0 errors reported from 00:00 to 10:57 UTC on 2026-12-29 | The arithmetic difference from the 100,000/day limit was 99,621, not verified remaining quota; adaptive analytics can be estimated or lag. |
| Worker inventory | 4 scripts | Existing applications share quotas; their names and settings are outside this project. |
| D1 inventory | 0 databases, 0 bytes listed | No existing database capacity consumed at the snapshot; published Free limits are 10 databases, 5 GB/account and 500 MB/database. |
| D1 activity | No analytics rows returned for the current UTC day | No activity reported; do not mistake a telemetry delay or empty result for an enforceable usage guarantee. |
| Queue inventory/activity | 0 queues; no current-day billable-operation analytics rows | No activity reported against the published 10,000 operations/day allowance. Recheck before activation. |
| Logs | 382 events, 1,742,806 bytes from 00:00 to 10:56 UTC | Endpoint reports the 500,000,000 bytes/day limit; subtraction from estimated ingestion is not verified remaining quota. |
| Access | API reports Access is not enabled | Infrastructure implementation must enroll/configure the Free service before creating the singleton policy. This does not invalidate confirmed eligibility. |
| Subscription billing details | HTTP 403; connection lacks Billing Read | Subscription catalog and billing-period details were not independently inspected. No permission or billing setting was changed. |

The current inventory and reported traffic leave ample numerical room for the one-business pilot. They do not establish that a consumer or JWT verification fits the Free CPU limit. Continue to require real deployed CPU, provider completeness, Access routing and safe recovery evidence.

## How to repeat the check

Use the selected connection and privately supplied account ID. Query zone metadata, Worker account settings/inventory, D1 database inventory, Queues inventory and Access availability using the documented APIs. For account-wide usage, use GraphQL `workersInvocationsAdaptive`, `d1AnalyticsAdaptiveGroups` and `queueMessageOperationsAdaptiveGroups` with explicit UTC windows. Query `/accounts/{account_id}/observability/usage/limit` and `/accounts/{account_id}/workers/observability/usage` for current limits and bytes. Never print account identifiers, login membership or unrelated service names to public CI output.

Treat access errors and missing datasets as unknown, not zero. If Free onboarding requires a billing-profile action the API cannot complete, request that one missing setup step; do not ask the owner to approve the already selected Free plan again. Do not enable a paid subscription.

References: [Workers analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/), [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/), [Queues metrics](https://developers.cloudflare.com/queues/observability/metrics/), [cost model](cost-model.md).

## Qualification of current-day headroom and telemetry (2026-12-30, historical)

**Superseding owner decision (2 January 2027 NZDT):** the [risk-managed Free-tier capacity criterion](free-capacity-acceptance.md) replaces the prior requirement for complete measured daily counters. The observations and vendor limitations below remain true historical evidence, not the new gate. Incomplete telemetry is explicitly partial/unknown, never zero or guaranteed headroom; actual Free plans, known-pressure refusal, conservative forecast, actual representative workload and all other gates remain required.

Do not confuse an account's confirmed Free subscription, inventory capacity or a
low observed metric with a complete UTC-day usage counter. Cloudflare's
[GraphQL Analytics documentation](https://developers.cloudflare.com/analytics/graphql-api/)
states that adaptive analytics is not its billing usage measure. A represented
row with a sample interval of 1 establishes that row's observed count, not
completeness of all invocations, usage categories or ingestion. Missing rows,
late arrivals, above-cap inventories and permission failures remain unknown.
The current staging readiness readback keeps the account-level and application
estimates explicitly partial; unknown or only partial evidence cannot authorize
a fixture activation or paid calibration.

The documented [account billing usage API](https://developers.cloudflare.com/api/billing/usage/methods/get/)
includes Workers request time-series data, but the current connection required
reauthentication for that deliberate read. No data or current headroom was
obtained. The separately documented [daily metered usage v2 endpoint](https://developers.cloudflare.com/api/billing/usage/methods/get-account-usage-v2/)
is labelled Alpha/Restricted, even though the specification includes free-tier
usage. Its eligible-account availability, current-day freshness, metric coverage
and ability to qualify complete headroom are not established. Neither endpoint
may be treated as a fallback to an authorization refusal or as an automatic
reason to widen account privileges. Continue to require independently reviewed
complete current usage and a positive forecast with the existing limits.

[Observability pricing](https://developers.cloudflare.com/observability/pricing/)
from December 2026 confirms the shared Free ingestion limit of 0.5 GB each UTC
day and seven-day retention. When the limit is reached the service stops ingestion
until the next UTC reset; query-level ABR=1 cannot recover dropped logs. For a
future multiday deployed fixture, retain the relevant actual
[account usage-limit status](https://developers.cloudflare.com/api/observability/usage-limit/methods/get/)
(normal, Free, byte limit, sample rate 1 and UTC boundaries) and independent
invocation/usage evidence across each active measurement window. A status after a
midnight reset does not qualify the previous UTC day. Capture completed windows
within retention and retain all diagnostics; no sampling, silence or unknown
row count is a substitute for the genuine CPU and workload proof. The status
endpoint reports limit and ingestion condition, not remaining bytes or a historic
per-window billing counter. Exact headroom and multiday completeness remain
open and may need additional reviewed, authorized evidence collection. No new
paid service or provider activity is implied.
