# Account capacity review

Read-only review on 2026-12-29, approximately 10:55-11:00 UTC, through the explicitly selected project connection. This public summary excludes account identity, account/zone IDs, login allowlist and unrelated resource names. It is a snapshot, not reserved capacity; repeat the check immediately before provisioning and activation.

| Signal | Observed result | Implication |
| --- | --- | --- |
| Intended domain | `niobium.co.nz` is active; zone reports Free Website | Correct zone is available. A zone plan alone does not prove the Workers plan. |
| Workers plan | Observability limit endpoint reports `plan=free`, normal ingestion, sample rate 1 | Confirms the account-level Free signal; owner also confirmed eligibility. |
| Workers requests | 379 requests and 0 errors reported from 00:00 to 10:57 UTC on 2026-12-29 | About 99,621 of the published 100,000/day allowance remained at that observation; analytics can lag. |
| Worker inventory | 4 scripts | Existing applications share quotas; their names and settings are outside this project. |
| D1 inventory | 0 databases, 0 bytes listed | No existing database capacity consumed at the snapshot; published Free limits are 10 databases, 5 GB/account and 500 MB/database. |
| D1 activity | No analytics rows returned for the current UTC day | No activity reported; do not mistake a telemetry delay or empty result for an enforceable usage guarantee. |
| Queue inventory/activity | 0 queues; no current-day billable-operation analytics rows | No activity reported against the published 10,000 operations/day allowance. Recheck before activation. |
| Logs | 382 events, 1,742,806 bytes from 00:00 to 10:56 UTC | Endpoint reports 500,000,000 bytes/day; about 498.3 MB remained then. |
| Access | API reports Access is not enabled | Infrastructure implementation must enroll/configure the Free service before creating the singleton policy. This does not invalidate confirmed eligibility. |
| Subscription billing details | HTTP 403; connection lacks Billing Read | Subscription catalog and billing-period details were not independently inspected. No permission or billing setting was changed. |

The current inventory and reported traffic leave ample numerical room for the one-business pilot. They do not establish that a consumer or JWT verification fits the Free CPU limit. Continue to require real deployed CPU, provider completeness, Access routing and safe recovery evidence.

## How to repeat the check

Use the selected connection and privately supplied account ID. Query zone metadata, Worker account settings/inventory, D1 database inventory, Queues inventory and Access availability using the documented APIs. For account-wide usage, use GraphQL `workersInvocationsAdaptive`, `d1AnalyticsAdaptiveGroups` and `queueMessageOperationsAdaptiveGroups` with explicit UTC windows. Query `/accounts/{account_id}/observability/usage/limit` and `/accounts/{account_id}/workers/observability/usage` for current limits and bytes. Never print account identifiers, login membership or unrelated service names to public CI output.

Treat access errors and missing datasets as unknown, not zero. If Free onboarding requires a billing-profile action the API cannot complete, request that one missing setup step; do not ask the owner to approve the already selected Free plan again. Do not enable a paid subscription.

References: [Workers analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/), [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/), [Queues metrics](https://developers.cloudflare.com/queues/observability/metrics/), [cost model](cost-model.md).
