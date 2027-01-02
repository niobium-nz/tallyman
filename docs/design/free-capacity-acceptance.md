# Risk-managed Free-tier capacity acceptance

Owner decision, 2 January 2027 NZDT: [#11](https://github.com/niobium-nz/tallyman/issues/11)
and [#1](https://github.com/niobium-nz/tallyman/issues/1) no longer require
complete measured current-UTC-day daily account-wide counters as the quota
acceptance prerequisite. This document records the reviewed source design
and candidate implementation; it is not an operational pass or permission
to execute an activation. The owner accepts residual interruption risk on a
shared Free account, not unbounded work, a paid plan or false measurement.

## Acceptance and unchanged safeguards

- Verify actual intended Free Workers/Zero Trust plan using the existing
  `inspectDeployment` / `freePlanStatus` subscription guard and actual available
  Observability Free/limit status; keep the existing exact stage/peer ownership,
  no paid feature activation, provider-free staging, no plan upgrade. A known
  paid/unverified required plan is not excused by unavailable usage metrics.
  The optional [`readObservabilityLimitStatus`](../../scripts/ops/OBSERVABILITY-LIMIT-STATUS.md)
  remains a categorical diagnostic, not a remaining-byte counter. Verify
  available current D1 inventory and Zero Trust seat aggregates where achievable;
  known exhausted/insufficient capacity refuses.
- Review latest available UTC-day account and application telemetry using
  the same twelve `QUOTAS` IDs, scopes and limits. Label native measured,
  adaptive estimated, partial, unknown and stale honestly. Incomplete telemetry
  alone does not fail the capacity review. An absent/unknown amount is never
  zero, a measured amount, a numerical remaining balance or a proof of
  entitlement. Compare every supplied known valid amount against a conservative
  forecast; refuse known pressure, insufficient margin and invalid facts.
- Retain existing positive conservative forecasts, fixed 245-job representative
  workload and 10x Queue allowance, staged bounded batches and exact local
  paid-intent/Queue/row/storage/CPU stops. Demonstrate actual deployed
  representative completion with observed quota failures absent in the
  successful workload; separately exercise safe bounded deferral/retry/pause
  under quota/rate-limit failure without intentional exhaustion, preserving
  pending work and no paid attempt if persistence is unavailable. Source-only
  fixture regressions are preparation, not deployed acceptance.
- Keep all existing exact sealed-artifact/workload/native telemetry proof,
  >=100 representative samples in each required scenario, Free CPU <10 ms at
  reported floor-ms precision and zero CPU-limit failures, auth/isolation,
  anonymous/alternate-host denial, no duplicate/paid provider submissions,
  #10 [isolated actual checkpoint/restore/no-paid-replay/recovery barrier test](operations.md#practical-staging-recovery-rehearsal) and #12/#13 dependencies.
  Neither the new review nor an optimistic forecast creates native owner
  review, physical quiet, actual custody, an executable epoch writer or a
  deploy/recovery authority. Preserve all existing operation holds.
- Monitor available telemetry and known pressure after launch; unknown or
  delayed metrics remain warnings/observable uncertainty, not a forced stop
  solely for incompleteness and not a false good-health or guarantee signal.
  Free shared-account traffic can still exhaust quota and interrupt service.

The reason for changing this one criterion is source-specific, not merely
account permissions. Historical protected staging readiness
[52775154760](https://github.com/niobium-nz/tallyman/actions/runs/52775154760)
passed but reported 6 measured, 1 estimated, 5 partial and 6 unknown metrics,
both Queue metrics incomplete, no durable evidence or qualified headroom.
Current D1 Insights reports delayed bounded top-list values; GraphQL Worker
and Queue data are adaptive, not complete account billing; log ingestion
status is categorical. See the retained investigation in
[account-capacity.md](account-capacity.md). Do not re-run refused requests,
acquire new scope or create a replacement native source merely to satisfy a
synthetic completeness assertion.

## Versioned capacity contract

Use one small shared pure `validateRiskManagedCapacity` in `scripts/gates`
with the existing `QUOTAS` limits and an explicit reference in milliseconds,
expected environment, cohort jobs and queue multiplier (default 10). No
new endpoint, network, file acquisition or effect is part of this function.
For the phase input, use the exact version-2 object:

```
{schemaVersion:2,environment:"staging",capacityPolicy:"risk_managed_free",
 capturedAt,quotas:[{id,scope,source,quality,coverage,reason,
   observedAt,windowStart,windowEnd,used,plannedAdditional}]}
```

`capturedAt` is a fresh positive safe integer at most one hour before the
explicit reference, at or before it. Every exact quota ID appears once;
source and scope are tied to that ID, no omitted or duplicate roles. Every
`plannedAdditional` is a positive safe integer strictly below that role's
existing limit (including explicitly conservative allowance for point
resources); Queue roles also require `jobs * 3 * multiplier` or more,
with safe integer multiplication and multiplier >=10. The final review
retains the existing 245 jobs and forecast proof. Unknown does not remove
the forecast requirement.

Use closed role-specific source vocabulary, mapped from the existing
usage-capture sources rather than a new generic "cloudflare" claim:

| Quota | Allowed known source/quality/coverage |
| --- | --- |
| All eight daily roles | `native_metered_utc` or `dashboard_metered_utc`: measured, complete or partial, only if a separately documented actual source supports that classification |
| Account/application D1 reads/writes | `cloudflare_d1_database_insights`: measured partial; `cloudflare_graphql_d1`: estimated partial |
| Account/application Queue operations | `cloudflare_graphql_queues`: estimated partial |
| Account requests | `cloudflare_graphql_workers`: estimated partial, not authoritative request meter |
| Account log bytes | `cloudflare_observability_usage`: estimated partial |
| D1 database count and account/owned bytes | `native_d1_inventory`: measured complete for the actual exact observed inventory; incomplete inventory is unknown |
| Account Access seats | `zero_trust_overview_aggregate`: measured complete for the actual exact organization aggregate; individual user flags are not this source |

A known row has `quality:measured|estimated`, explicit `coverage`,
`reason:null`, nonnegative finite safe numeric `used` (measured must be a
safe integer, estimates may be fractional), no signed zero, and positive
safe integer time coordinates. Daily `windowStart` is exactly current UTC
midnight; `windowStart <= windowEnd <= observedAt <= capturedAt`.
A point-time window has `windowStart===windowEnd===observedAt`. Mark older
than one hour current-day values by observation time or window end as stale advisory, not silently fresh;
retain known pressure even if stale. A prior-day daily value is not a
current observation and must instead be explicitly unavailable/stale in
the current-day review. Reject malformed, future or wrong-day supplied
known facts rather than silently drop them. Check positive remaining
margin using `ceil(used) + plannedAdditional < fixed limit`, safe integer
arithmetic even for an estimated fractional value. Known high values
cannot be overridden merely because they are partial or stale.

An unknown row has `quality:unknown`, `coverage:unknown`, `used:null`,
`observedAt/windowStart/windowEnd:null`, and `reason` from the existing
`not_collected`, `permission_denied`, `unavailable`, `incomplete` plus
`stale`. Source is `unavailable` or one recognized attempted source for
that exact role; no fake numeric zero/time. Do not evaluate numerical
remaining headroom on that row; validate only its explicit forecast
against the policy and report an unknown-risk advisory. A future operator
review must retain available known evidence; the validator cannot prove
that an operator supplied every available observation. Source receipt
and trusted review requirements still govern actual use.

The return is an unchanged exact review plus fixed categorical counts of
known-complete, partial/estimated, unavailable, stale and known-pressure
checks; never expose account/metric values in public summaries; no actual
source proof, entitlement or authority is minted. Do not use `headroom`
"passed" to mean guaranteed remaining quota. Legacy version-1 numeric
`validateHeadroom` input remains a narrowly separate historical/strict
format with its existing restrictions; no automatic migration of zeros or
unknowns, no weakening of old receipt interpretation. Future risk-managed
reviews use explicit version 2. Any old v1 final evidence must not satisfy
the new final criterion without revised actual acceptance evidence.

## Exact integration plan (review then implement)

1. Add the common closed risk-managed review policy and source mapping;
   retain old `validateHeadroom` branch independently and route the explicit
   v2 format through the new validator. Existing staging `start`, resume,
   prepare-claims/retention, restoration, loss probe, retention windows
   and retained-pilot/predecessor consumers already use that function.
   They keep their existing exact owner flags, actual `inspectDeployment`
   plan/identity/paused readbacks, current artifact, recovery/budget guards,
   finite deadlines, and repeated review checking. No change to effect calls,
   no actual held writer, no implicit operational permission. Add an actual
   Free-plan/no-paid-feature check at the existing deployment/operation
   fences where needed using the existing exact subscription/binding guard,
   not a caller-trusted assertion. Existing diagnostics remain not-evaluated.
2. Final `contract.mjs` evidence and checked-in `evidence.schema.json`
   advance to `schemaVersion:2`, include exact `capacityPolicy`, and use the
   same risk row shape plus `proofSha256`: known rows require actual source
   proof hash, unknown rows require `null` (reason still explicit, no fake
   proof). JSON schema known/unknown alternatives are disjoint; custom
   `matchesSchema` must implement the exact same alternatives. Final
   `evaluate.mjs` uses the common review policy with the existing `forecast`
   and 245 jobs, exposes a `capacity_review` result and fixed incomplete/
   stale risk advisories instead of claiming exact headroom. Require
   `free_plan_no_paid_features` and `quota_rate_limit_safe_deferral` in
   the existing actual controls list; add explicit zero `quotaLimitFailures`
   in the completed representative synthetic run. These are actual evidence
   obligations, not automatically passed by source. Keep all original
   checks/CPU/workload/scenario/unique sample and proof verification.
   `cli.mjs` still verifies every present actual proof; null is allowed only
   for explicit unknown quota proof, never for required forecast, actual
   plan/control/workload, capacity observations or other proof references.
   No synthetic origin passes deployed provenance; old final v1 schema
   must not pass the new final evaluator. New known/partial field hashes
   require trusted private source review as existing non-telemetry proofs;
   a JSON assertion/hash alone does not authenticate actual meter/control.
3. Retained preclaim five-record **headroom** version 2 and its forecast
   receipt use `capacityPolicy:risk_managed_free` and these same exact rows,
   respecting known hashes/null unknown and explicit planning amounts. Keep
   other four record schemas, private receipt path/size/byte hashes/parent
   chain/target/source/timing/controller/owner reference and original old
   v1 headroom validation exactly separate. The reviewed forecast v2
   source/disposition explicitly means owner-reviewed risk-managed forecast,
   not measured-complete; require same exact supplied headroom/forecast
   binding/receipt/distinct digest and per-role positive plan. Preserve
   existing legacy candidate helpers and receipts as v1/candidate-only;
   no requirement to manufacture absent daily proof roles or reinterpret a
   partial D1 report as measured. The two existing raw telemetry asset
   role associations remain untouched; if a new v2 record carries null
   unknown proof slots, report unresolved other proof roles categorically,
   not the old fixed implied known measurement count. Do not enable the
   actual writer, final controller, new raw role acquisition or storage.
4. `plan.mjs` remains proposal only; update policy documentation and add
   explicit versioned capacity review input/output only where needed to
   make the actual same forecast consistent, retaining historical
   plan-only inputs and no execution authority. Genuine known pressure
   remains blocked; unknown risk is reported distinctly, never assumed zero.
5. Independently qualify local quota/rate-limit deferral behavior derived
   from existing `dispatchPending` reservations, ordinary consumer claim/
   paid-intent/persistence guards and finite Cron/Queue settings/repair
   deadlines. Invent failed/ambiguous Queue send, D1 reserve/read/write
   and rate-limit responses; verify existing bounded work, pending durable
   state, no paid work on missing persistence, contained retries and no
   automatic upgrade. Correct only genuine source failures with separate
   exact review. Retain existing actual operation gates and actual staged
   failure proof obligation. Do not force exhaustion, retry a refusal,
   add a paid provider or operate a real service. Post-launch existing
   `assessUsage` retains partial/unknown warnings and app stop thresholds;
   ensure a known available account cap reached signals stop rather than
   merely warning, with tests and no new arbitrary threshold or attempt cap.
6. #12 has a separate `validateCalibrationHeadroom` strict v1 production
   preflight despite its required re-evaluation of final #11 evidence.
   Keep it unchanged pending explicit confirmation that the accepted quota
   proof model also applies to production's current capacity review.
   A future consistent v2 production adapter can reuse the exact common
   semantics, 3-job/90 minimum Queue plan and actual Free readbacks if
   approved; all provider cost/reset/credential, cumulative $1, paid intent,
   current release/evidence and quiescence guards stay unchanged. This
   design does not approve production, paid activity or #12 completion.

### Review and test obligations

Use only invented private fixtures and local existing test adapters.
Test all twelve exact roles, mixed measured/partial/estimated/unknown and
all-unknown explicit reasons with positive plans; known fresh and stale
pressure, fractional rounding/overflow, wrong scope/source/quality/time/
version, duplicate/omitted role, invalid zero/time/proof substitution,
forecast/Queue margin and legacy/current separation. Verify old retained
hashes/parent and all strict actual noncapacity gates remain intact, and
that a synthetically passing capacity shape never establishes deployed
provenance, actual custody/quiet/owner/restore or activation. Unknown null
proof is not demanded from Cloudflare; known proof bytes and every other
required role remain mandatory. Include existing complete local gate,
collector, ops, calibration preflight, artifact, recovery and contract
schema regression suites. Independent review of exact design and each
source batch before ordinary draft publication/CI; no merge, release or
runtime acceptance from this design.

### Candidate implementation and remaining real evidence

The draft implements common `risk-managed-capacity.mjs`, closed final v2
schema/evaluator and explicit phase v1/v2 dispatch; the final proof reader
still checks all listed bytes and required references. The v2 retained
headroom/forecast records preserve the other four v1 private records, and
the two established raw-role association is unchanged. Existing isolated
D1/Access point candidates stay explicitly v1. The offline planner accepts
v2 review input only for the bounded proposal; unknown/estimated does not
establish actual or future-day capacity. Existing subscription inspection
continues to refuse paid/unverified Free plans, independent of review
quality. Existing staging phase deployment inspections now also apply the
already implemented no-external-log-sink predicate to their same settings
readback for admission and qualified evidence. Exact owned pause, Cron
removal and expired cleanup paths preserve their original containment
ownership checks without requiring a clean sink policy; their receipts
remain not evaluated and cannot establish the final Free-plan control.
Subsequent start and evidence inspection remain strict. No new request or
production change. The additional final plan/deferral proofs and zero quota-limit
failures in the successful representative run remain actual evidence
requirements. Fictional SQLite/adapter tests exercise ordinary bounded
publication reservation, throttled send and D1 persistence failure before
provider submission. Current-UTC-day known account quota pressure (including
a delayed partial estimate) and fresh account storage at the fixed existing
limits now emit stop signals through existing operations pause; an unknown
or previous-day daily amount does not. No new native capture path, authority,
price, attempt ceiling, billing change or paid-calibration guard was added.

The draft is unmerged and not deployed. Actual original retained custody,
quiet/controlled restoration, current Free plan and available telemetry
review, representative workload/CPU and deliberate bounded failure evidence
remain outstanding. Source tests do not satisfy any of those actual gates.
