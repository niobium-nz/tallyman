# Owner operations and recovery

These commands are implementation tooling, tested with synthetic SQLite/API fixtures. They have not exercised live D1 Time Travel or proved Cloudflare Free CPU behavior. They never call DataForSEO, reset paid attempts, release reservations, or enable a paid plan. Run trusted code with the approved protected account token; use the same serialized deployment/operations lock as release CI. Do not run a deployment concurrently with these commands.

The committed environment manifest selects the Worker/database. Inject `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` privately. Operations need `D1 Write` and `Workers Scripts Write`, restricted to the selected account; do not assume database-specific permission scoping. D1 Read cannot execute mutating SQL. Workers Scripts Write also covers the Queue and schedule inventory used before restoration. The current Time Travel restore endpoint omits permission-group metadata, so actual restore authorization remains part of the deployed rehearsal. Never put credential values on command lines or enable shell tracing. Worker settings changes inherit every existing binding except the explicit scan switch and incident recovery lock; after each change the tool verifies the DB binding, environment, and switch again.

## Routine controls

```sh
node scripts/ops/cli.mjs status --environment production
node scripts/ops/cli.mjs pause --environment production --reason owner_pause --apply
node scripts/ops/cli.mjs unknown --environment production --out /owner-private/tallyman/unknown-review.json
```

`unknown` reads a bounded page of 100 records. It prints counts only; the optional private file contains job/task IDs and a cursor. Pass that cursor with `--cursor` for the next page. Files must be outside this public checkout, mode 0600, and at most 10 MB. New output refuses to overwrite an existing file. Neither raw provider responses nor secrets are included.

Pause verifies the Worker hard switch is false and D1's operational pause is set. It attempts both stops even when one fails; incomplete confirmation exits nonzero. Up to two requests already past durable intent may finish. A pause does not rewrite their results. Resume requires an enabled phase and an existing matching `release_approved` (production) or `calibration_approved` (development) audit record written by the protected approval/release step. Supplying a CLI flag does not create either approval or enable a phase.

Use the [calibration lifecycle](../calibration/README.md) to prepare and activate the initial three-point cohort. Routine resume does not substitute for its source, gate, provider-limit and untouched-cohort checks. Its `finish`/`stop` commands also disable the calibration business and remove its dispatcher Cron while preserving all paid evidence.

```sh
node scripts/ops/cli.mjs resume --environment production --phase production --approval-id APPROVED_RELEASE_ID --acknowledge-alerts --apply
```

Review outstanding alerts first. Resume checks D1 recovery is inactive and the external `RECOVERY_LOCK` binding is absent, empty, or literal `clear`, enables the Worker switch while D1 remains paused, then conditionally clears the D1 pause. A failed final update therefore leaves collection stopped. The owner-facing web API remains read-only.

## Retention and measured limits

`runOperations(repository, nowSeconds, usageObservation?)` performs one bounded maintenance pass. It deletes at most 25 terminal job rows older than 13 calendar months, 25 expired summaries whose detail has gone, and 100 known-ephemeral audit events older than 90 days. It preserves scans/reservations, configuration, unknown or in-flight paid evidence, recovery records, release/configuration events, current-day paid evidence, and publication audit records attached to unresolved work. It does nothing during active recovery.

For an owner review before routine cleanup, run the read-only preview in the
existing trusted operations context (no `--apply`):

```sh
node scripts/ops/cli.mjs retention-preview --environment production
```

It reports counts and inclusive UTC date ranges for at most the next 25 jobs,
25 summaries (including those made eligible by the selected job deletions)
and 100 ephemeral events. Job/summary dates are their scan's scheduled dates;
audit dates are the events' creation dates. Empty categories have null ranges.
When no scan is old enough, an indexed date check skips the job search; the independent audit selection still runs. Once an old scan exists, the usual candidate checks apply. An active recovery reports zero candidates. The result is a single read
snapshot, not approval or a guarantee of the next invocation's result if time
or data changes. Keep this owner-only output private. This command neither
runs cleanup nor changes schedule, pause or recovery controls.

Use the distinct operations Cron Trigger `45 * * * *` for one operations-only invocation each hour, separate from the dispatcher Cron Trigger. Route by the event's cron expression and use actual time for deadlines and retention. The operations branch must not admit or dispatch work. Cron activation follows the release proofs; this source does not establish deployed CPU behavior. Measure the combined handler on Free before activation. At the pilot's weekly data volume, hourly batches exceed routine retention needs. The function returns aggregate alerts and deleted-row counts; it sends no messages.

Fresh optional usage observations activate the reviewed stop thresholds: any CPU-limit termination, 50,000 daily D1 writes, 2.5 million daily D1 reads, or 350 MB database size. Earlier warnings are 25,000 writes, 1 million reads, and 250 MB. Queue estimates warn at 5,000 and pause at 7,500 daily operations. Monthly held reservations warn at USD 4; development reservations warn at USD 0.80. These include recovery accounting. Old or absent usage observations generate an explicit warning; missing telemetry is never treated as zero. Cloudflare usage ingestion remains an integration task, and local metrics do not establish account-wide headroom.

For the daily read-only health job, inject the approved service-token credentials as `ACCESS_SERVICE_TOKEN_ID` and `ACCESS_SERVICE_TOKEN_SECRET`, plus `TALLYMAN_ENVIRONMENT`. Run `node scripts/ops/health.mjs`. It checks private status, exits nonzero on stale/unknown/degraded state, and prints generic categories only. It follows no login redirects, caps its response, and sends no email itself. Configure ordinary GitHub failed-workflow notifications for the already designated owner and verify delivery during deployment. The committed [health workflow](../../.github/workflows/health.yml) runs daily only when repository variable `TALLYMAN_RELEASED` is `true`; its default is inactive. Manual main-branch dispatch only checks production; trusted staging readiness uses the existing separate staging pair. Use the separate GitHub `monitoring` environment, restricted to main, with only those two read-only service credentials and no deployment approval requirement; it must contain no Cloudflare mutation token or provider credential. The production Access machine policy authorizes the original exact release principal and only the separately enrolled exact monitoring principal (when configured); staging remains singleton. Each authorizes read access to the full private application hostname, including assets and ranking data. Release smoke needs those reads; the health script itself requests only status. Treat this credential as access to all private application data. The HTTP read API provides no mutation path. After release, an unexpected pause also fails health so a cost/quota stop reaches the owner. For an intentional long pause, either accept the expected failure notifications or set the release variable false and record when to re-enable it. Notification delivery is an unverified deployment gate until the designated owner observes an intentional failure. Only after manual production health succeeds with the enrolled monitoring pair, an explicitly requested manual `notification_test: true` (default false) runs the same protected authenticated health read; only if that read succeeds does its final step intentionally fail with the fixed `intentional_notification_test` marker. This tests GitHub's owner notification route, not a real service alert; no schedule or state changes and never executed automatically.

Private `/status` degrades at the held budget warnings and operational alerts, including missing/stale/unknown usage. The bridge below accepts reviewed manual Cloudflare captures and the bounded read-only capture helper. Human account-dashboard review remains necessary; automatic collection/import is not enabled. Missing metrics never mean zero.

## Private usage import and CPU review

The strict version-1 contract is `src/worker/usage.ts`. Captures contain Unix-second `capturedAt`, environment, exact owned database/Worker/Queue identity and every `USAGE_METRICS` key. Every metric states `quality` (`measured`, `estimated`, `unknown`), approved `source`, fixed `scope`, `coverage`, `value`, UTC `windowStart/windowEnd`, `observedAt` and `reason`. Daily windows begin at UTC midnight; storage uses a point-in-time window. Adaptive GraphQL and ABR-adjusted log values must be estimated. Missing fields, invalid sources/scopes, future times and non-finite/negative values are rejected.

Unknown metrics have null value/times, unknown coverage and a reason: `not_collected`, `permission_denied`, `unavailable` or `incomplete`. Known metrics have null reason. Partial known values may conservatively trigger existing thresholds and produce an incomplete-coverage warning. Account totals cannot substitute for owned-resource metrics. Account observations are retained for headroom review; this foundation adds no new account-threshold policy.

For a bounded starting observation, an operator can run the read-only capture helper in the trusted owner operations context:

```sh
umask 077
mkdir -p /private/tallyman
node scripts/ops/usage-capture.mjs capture --environment production --out /private/tallyman/usage.json
```

Use an existing owner-controlled private directory outside the checkout (mode 0700) and a new filename for each collection. The helper only reads Cloudflare metadata/analytics using the existing protected account ID and API token; no new privileges are required or requested. It verifies the exact selected Worker bindings against both manifests before and after collection, including a direct [Queue identity readback](https://developers.cloudflare.com/api/queues/methods/get/) by the recorded ID and exact name. A missing or changed Queue aborts the capture without output. It exports only the version-1 aggregate record (mode 0600), not account IDs, credentials, raw logs, unrelated service names or provider results. Output is never overwritten. Stdout reports counts only. It does not import or update any state, schedule work, or establish permission to enable collection.

The helper currently implements these supported source subsets:

- **D1 storage:** one bounded [account inventory](https://developers.cloudflare.com/api/d1/methods/list/) (`GET /accounts/{account_id}/d1/database`, page 1, up to 50 rows). Require explicit total count and complete, unique resource identity; the exact owned and recorded peer databases must match. Use each reported `file_size` in bytes and sum only a complete inventory of valid sizes for the account metric. Both are measured inventory snapshots at the request time, not billable reads/writes or guaranteed free capacity. If the account inventory is incomplete, both values are unknown; if only another database's size is missing, the account value remains unknown even though the known owned size can be reported.
- **Daily D1 row reads/writes:** [D1 Insights usage API](https://developers.cloudflare.com/api/d1/insights/methods/databases/) `GET /accounts/{account_id}/d1/insights/databases` in an explicit UTC-midnight-to-request-time window, ordered by descending reads, limit 100. Require matching UTC response window, reported count, valid distinct UUIDs, descending read order, exact selected identity (and peer identity when present), and safe nonnegative integer counters. A top-N response reaching its limit is ambiguous and unknown. Sum all valid returned databases for account reads/writes, including those deleted in the window; do not restrict totals to current D1 inventory. An absent selected database remains unknown, not zero; account totals from the reported nonempty set stay partial. Counts are **partial measured** because recently completed batches may not yet appear. The API documents D1 Read/Write as accepted permissions; permission errors produce unknown metrics without widening permissions.
- **Observability logs:** [usage API](https://developers.cloudflare.com/api/observability/methods/usage/) `GET /accounts/{account_id}/workers/observability/usage` from UTC midnight to request time (milliseconds; `tz=UTC`). Use ABR-adjusted `eventSize` summed across daily bins/datasets/services for the account, and the exact Worker service in the `workers` dataset for the Worker. Both are **partial estimated** values: delayed ingestion, sampling and accounting differences prevent these figures from proving available quota. Empty/missing bins, conflicting counts, duplicate dimensions and invalid windows are unknown, not zero. Permission denials remain explicit unknowns; no fallback to a different account or wider scope. See the separate [Observability limit status diagnostic](OBSERVABILITY-LIMIT-STATUS.md): an optional categorical readback of limited/restricted retention, not a positive byte or headroom measurement and not a default capture/workflow.

- **Optional daily Queue operations:** append `--queue-analytics` to the capture command, using the same existing protected account token. This opts into one fixed read-only GraphQL query over HTTP POST at `https://api.cloudflare.com/client/v4/graphql`, not a mutation. The [Queue metrics contract](https://developers.cloudflare.com/queues/observability/metrics/) identifies `queueMessageOperationsAdaptiveGroups.sum.billableOperations` as the write/read/delete operation total. Query UTC midnight through the request second (inclusive), group by minute, and use the exact verified Queue ID for the owned filter and returned dimension. The returned dimension is spelled `queueId` (matching the filter) on the current wire API. The official metrics table prints `queueID`, but a read-only schema smoke at 2026-12-30T06:36:03Z through an existing separately authorized analytics connection rejected that spelling and accepted `queueId`. The successful query returned no rows for either scope; those observations remain unknown, not zero. The account total comes from a separate unfiltered-by-Queue aggregate in the same explicitly filtered account node, without listing or identifying other Queues. Each result is bounded to one day's minute buckets; duplicated, malformed, out-of-window, truncated or omitted rows remain unknown. These are **partial estimated** GraphQL observations, not exact billable usage or proof of headroom; the [analytics service](https://developers.cloudflare.com/analytics/graphql-api/) warns that analytics datasets are not billing records. The protected token may not already have the [Account Analytics Read](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/) access required for GraphQL. No new scope or credential is requested: a denial is unknown and no retry or alternate credential is attempted. HTTP 200 with GraphQL errors is also unknown. The bounded query has synthetic response/aggregation tests and the separate empty-result schema smoke above. This does not establish that the routine protected operations token can query Analytics, nor validate any known live operation estimate.

For example, use a new private path:

```sh
node scripts/ops/usage-capture.mjs capture --environment production --out /private/tallyman/usage-with-queue.json --queue-analytics
```

The summary prints only known/unknown counts and the two Queue capture categories (`estimated_partial`, `permission_denied`, `unavailable`, `incomplete` or `not_collected`), never counts of operations themselves or account/Queue identities. Without the flag Queue metrics remain unknown/not collected. If the existing protected token lacks analytics access, an operator may separately review the same metric and exact UTC window via an already authorized read-only analytics connection, record the verified Queue and account scope privately and use the existing manual import contract. Do not acquire new privileges or substitute another account, and do not replace an omitted value with zero.

- **Optional daily Worker HTTP fetch-handler invocations:** append `--worker-analytics` to the existing capture command. Current authorized Business-connection GraphQL **schema introspection only** confirms `workersInvocationsAdaptive.dimensions.eventType` distinguishes fetch, RPC, cron, queue and other event types, and reports `unknown` for unsupported/earlier data. The fixed query filters `eventType: "fetch"` and exact UTC-midnight-inclusive through the request second-exclusive. It includes non-2xx and `httpResponseStatus: 0` (no response), and all represented old and current versions; it never uses response status as the HTTP selector. The [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) distinguish invocations by type and version; [static-only requests](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) bypass Worker invocation, while Worker-first asset paths invoke it. The owned scope requires exact manifest Worker name and existing ownership marker plus stable script tag from exact service metadata before and after capture, verified again in returned dimensions. Account totals are separately aggregated under the exact selected account, without collecting other Worker names or versions. Bound rows to 2,048 with a cap sentinel, require exact valid UTC minutes, response status, owned version identifiers, explicit positive safe integer request sums, and finite sample intervals at least one. Reject missing/empty, zero, duplicated, malformed, out-of-window or truncated responses and any represented unknown-event group. Empty unknown-event probe does not prove absence. Count already ABR-adjusted request sums without multiplying by sampling interval. These 2 metrics are **partial estimated** `dynamicRequests` and `accountDynamicRequests`, not total account quota, billing, exact customer HTTP traffic or available headroom. Worker-to-Worker fetches/caching and other invocations or shared products can differ from [billable inbound requests](https://developers.cloudflare.com/workers/platform/pricing/); analytics delay and [adaptive sampling](https://developers.cloudflare.com/analytics/graphql-api/sampling/) also prevent quota guarantees. Exact positive traffic estimates may activate the existing owned 10,000 warning. Use only existing protected token; permission denial remains unknown, no added scope and no alternate account/token. This confirms schema semantics, not actual Worker count or protected token access. No new live telemetry query or metric value validation performed.

For combined optional estimates use `--queue-analytics --worker-analytics` on the same capture invocation. Existing private summary prints only each scope's fixed category, not counts or identities.

Owned CPU-limit terminations remain unknown/not collected. The GraphQL status is an unconstrained string; [Workers Metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) documents `exceededResources` as encompassing multiple resource failures, whereas [runtime outcomes](https://developers.cloudflare.com/workers/observability/errors/) distinguish `exceededCpu` from `exceededMemory`. Adaptive aggregate status cannot establish authoritative unsampled CPU-limit terminations or absence of failures. Supply separately reviewed exact Workers Logs observations only where authorized and supported; otherwise retain unknown. Do not replace richer or fresher evidence blindly; compare privately and preserve known CPU alerts before import. The importer cannot authenticate manual assertions or establish telemetry completeness. The capture helper is not release-gate proof, notification, a daily job or automatic pause/resume mechanism.

Run in the existing trusted owner operations job with protected `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Use the shared `tallyman-cloudflare` concurrency group, `cancel-in-progress: false`, and the selected protected environment. Serialize with deployment, recovery and other owner operations; do not run simultaneous local sessions. Do not add mutation credentials to the read-only monitoring environment.

```sh
node scripts/ops/usage-import.mjs import --apply --environment production --file /private/tallyman/usage.json
```

The importer validates both manifests/isolation and live DB/environment/Queue bindings, refuses recovery locks or active recovery, and stores one bounded latest audit record. No migration is needed. Older captures and conflicting same-time captures are rejected. Output contains aggregate status only. No API failure is automatically retried. Review private state after a compare-and-swap conflict before retrying.

`runOperations` loads this record when no explicit observation is supplied. Unknown/stale data warns, including a stale data window hidden behind a recent collection time. Fresh measured or estimated application metrics trigger the existing thresholds. Imports preserve pause and cannot resume. Fresh stops pause both controls before evidence writes, so write conflicts cannot leave a newly stored stop signal running.

A fresh positive CPU observation sets a separate durable signal. Missing, stale and fresh-zero imports cannot clear it. A malformed stored CPU signal also stops collection. A first stale observation warns rather than acting as current threshold evidence; review historical failures manually. These records are excluded from ephemeral audit cleanup.

After investigating the CPU failure, acknowledge it explicitly:

```sh
node scripts/ops/usage-import.mjs clear-cpu --apply --environment production --reviewed --approval-id cpu-review-2027-01
```

This retains both pauses, records an immutable review event and sets a reviewed watermark. Reuse of an approval ID for a new incident is rejected. A complete cumulative daily count at or below the reviewed value does not repeatedly relatch; an increase or a new-day positive count does. New partial observations beyond the reviewed interval relatch conservatively. The existing owner resume command separately validates this signal and refuses unreviewed or malformed CPU evidence. Clearing is never automatic resume and never clears recovery locks.

Tests use synthetic API/SQLite evidence. Automated ingestion, integration timing/coverage and deployed notification delivery remain implementation/deployment checks.

## Seven-day Time Travel procedure

D1 Free Time Travel can restore within the previous seven days. It does not provide independent account-loss recovery. No independent backup service or scheduled export is required. An incident does require a small **private recovery checkpoint outside the database being restored**, so restoring an older database cannot erase knowledge of reservations and paid slots. This is an incident control record, not a backup of rankings or a new storage service.

Use an existing owner-controlled durable private directory. A Cloud task workspace or ephemeral CI runner alone is not a durable checkpoint destination. Retain the checkpoint on that existing private storage before invoking restoration. Its digest detects accidental changes, not a malicious replacement; protect its ownership and permissions. Do not upload it to public Actions artifacts, issues, source control, or chat. If no durable incident checkpoint can be retained, stop at pause/inspection and do not restore or resume automatically.

Before any actual restore, a local-only check can compare the original
checkpoint and the separately retained private copy without Cloudflare
credentials, network access, or changing either file:

```sh
node scripts/ops/cli.mjs checkpoint-verify --environment staging \
  --checkpoint /owner-private/tallyman/incident.json \
  --retained-copy /owner-private/tallyman/retained/incident.json
```

This compares two read snapshots of distinct private regular files (at
most 10 MB each) and checks the existing checkpoint digest, structure and
selected environment/manifest. It prints only categorical results. It is not proof
of physical storage independence, retention through failure, current cloud
state, or approval; it cannot replace the existing durable-copy review,
quiescence check, or other recovery gates.

1. Pause, wait for recent in-flight requests to settle, and capture effective monthly/development reservations, permanent slot identities, and recent/unresolved paid-intent metadata:

   ```sh
   node scripts/ops/cli.mjs recovery-prepare --environment production --checkpoint /owner-private/tallyman/incident.json --apply
   ```

   The command first resolves/creates the private output directory outside the checkout and exclusively reserves a new mode-0600 file. A conflicting, inaccessible or invalid destination therefore fails before the recovery preparation starts. It confirms the reserved file still matches before writing and flushes the completed checkpoint. This preflight does not guarantee free disk space or survival of later filesystem failures. If preparation starts and fails, the reserved file remains (possibly empty or incomplete); it is not a trusted checkpoint, and no automatic retry or cleanup is authorized. Inspect the incident before selecting any subsequent action.

   The command sets the external Worker switch false before inspection, sets a separate `RECOVERY_LOCK` Worker binding, then sets D1 recovery active. The lock contains the incident ID and checkpoint digest; it survives a database restore. All deployments/bootstrap and background collection must refuse an active lock. An absent, empty, or literal `clear` binding is inactive; any other value is active. The operations tool writes literal `clear` when completing recovery. It refuses a checkpoint while a paid request started within the previous two minutes. It does not sleep or resend a provider request. After the wait, rerun with a fresh private filename if needed. A file-write failure keeps collection stopped. A failed checkpoint capture can leave the lock in a `preparing` state. Do not clear that lock or recapture automatically: inspect the incident and recover the trusted checkpoint first; the tool intentionally refuses a second preparation under an existing lock.

2. Inspect the incident privately, choose a good UTC restore timestamp within seven days, and retain the checkpoint durably. Before restoration, disable this Worker's Cron Triggers and pause delivery on its owned Queue while keeping both application pauses and the external incident lock active. Preserve the original settings privately for later reviewed reactivation; do not purge messages or delete the consumer.

   Verify that all background invocations started before the lock have ended, using supported platform observations and current documented propagation/runtime bounds. A zero queue backlog, an expired job lease, the absence of recent paid requests, or the current binding value alone does not establish this. Retain the evidence with the incident record. If completion cannot be established, do not restore. D1 Time Travel can temporarily restore `recovery_control.active=0`; SQL recovery guards cannot protect that interval from an old invocation carrying pre-lock Worker bindings.

   The next command is destructive. `--checkpoint-retained` attests that the owner has retained the incident record outside the database and ephemeral runner. `--quiescence-verified` attests to the preceding review; it is not an automatic drain measurement. The command additionally reads back zero Cron Triggers, paused delivery for the exact owned Queue, and no current claimed leases or recently started paid requests:

   ```sh
   node scripts/ops/cli.mjs recovery-restore --environment production --checkpoint /owner-private/tallyman/incident.json --timestamp 2027-01-06T00:00:00Z --checkpoint-retained --quiescence-verified --apply
   ```

   Replace the example timestamp with the reviewed incident target. The tool calls the official D1 Time Travel API once, never automatically retries an ambiguous restore, and immediately reasserts the D1 pause. D1 restoration does not restore Worker settings, so the independently verified hard stop and incident lock survive. Resume checks the external lock even if restoring D1 reverted its recovery flag to inactive. A lost response requires inspection, not blindly running restore again.

3. Inspect the restored database while keeping both stops active, then install its recovery barrier:

   ```sh
   node scripts/ops/cli.mjs recovery-inspect --environment production --checkpoint /owner-private/tallyman/incident.json --apply
   node scripts/ops/cli.mjs recovery-barrier --environment production --checkpoint /owner-private/tallyman/incident.json --apply
   ```

   The barrier step applies migration 0003 if restoring a compatible earlier schema that lacks all recovery tables. A partial/unrecognized recovery schema stops for review. It holds any lost reservation amounts in immutable recovery accounting, restores permanent business/slot blocks, preserves paid evidence (including today's distinct intents for the 245-attempt UTC-day limit), cancels old unspent work, changes unresolved started work to unknown, and advances old schedules to the next future Wednesday. Each operation is idempotent; failures leave recovery active. It does not reconstruct rankings or resubmit lost calls.

4. Compare the checkpoint, available provider task/charge records, restored schema, foreign keys, budgets, and read-only dashboard samples. Old messages must either address terminal jobs or encounter the permanent paid-slot barrier. The tool checks accounting/evidence completeness and integrity; provider/account review and authenticated dashboard checks still require the owner. Record the review, without claiming an unknown result is known:

   ```sh
   node scripts/ops/cli.mjs recovery-complete --environment production --checkpoint /owner-private/tallyman/incident.json --reviewed --apply
   ```

   Completion marks preserved incident evidence as reviewed but unknown, leaves all reservations held and past slots blocked, and clears recovery-active mode. Only after that completion is read back does it set the external incident lock to `clear`. Both normal collection stops remain on; Queue delivery and Cron also remain disabled. Re-enable the reviewed original delivery/trigger settings and resume separately through the appropriate approved phase/release process. Never reset an old job, reuse a lost calibration approval ID, delete accounting, or backfill a historic paid slot.

A new recovery checkpoint includes prior recovery offsets, slots, and evidence, so repeating restoration cannot replenish development or monthly capacity. If the live database is too corrupt to capture trustworthy accounting, or the target predates the supported schema, leave the Worker hard-off. Reconstruct accounting through a reviewed incident process before any resume; the tooling does not guess a free budget.

## References

- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/).
- [D1 database API](https://developers.cloudflare.com/api/resources/d1/subresources/database/).
- [Worker settings API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/).

### Verified production monitoring notification route

On 30 December 2026, native production health run [52729242316](https://github.com/niobium-nz/tallyman/actions/runs/52729242316) passed. The explicitly requested notification-test run [52729457949](https://github.com/niobium-nz/tallyman/actions/runs/52729457949) passed its protected real health read and then intentionally failed at the notification-test marker. The designated owner’s authenticated GitHub in-app CI notification was observed at 23:19 NZDT for that exact failure. This proves the in-app route, not email delivery or activation of the daily schedule. No notification preferences were changed. Actual D1 recovery and other #10 acceptance gates remain outstanding.

### Verified staging storage and restrictive Queue pause

Native small storage proof [52725339759](https://github.com/niobium-nz/tallyman/actions/runs/52725339759) and large fictional storage proof [52731280035](https://github.com/niobium-nz/tallyman/actions/runs/52731280035) passed. Protected one-time staging Queue pause [52731653663](https://github.com/niobium-nz/tallyman/actions/runs/52731653663) passed: independent readback gave explicit delivery_paused=true, exact unchanged producer/consumer and other Queue settings, and unique retained private intent/result verified. This is the restrictive pause and storage-proof receipt only, not measured quiescence, quota headroom, epoch admission, fixture execution or launch. The combined source external epoch hold is still unconfigured; no custody/activation result is claimed.
