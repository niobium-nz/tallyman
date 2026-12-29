# Protected three-point calibration

This implements the operator controls for [#12](https://github.com/niobium-nz/tallyman/issues/12). It does not establish a deployed Free pass, provider completeness or a successful pilot. Complete [#11](../gates/README.md) before live use. The ordinary release workflow leaves collection paused and never synchronizes provider credentials or runs these commands.

These are operator CLI controls. The protected handoff from the existing GitHub-only provider secret remains an integration task before live use. Do not copy its value into this checkout or upload private evidence to public Actions artifacts to bridge that gap.

Use a trusted checkout of the tested revision, its original sealed artifact, complete environment manifests and one serialized protected production operations context. Never run release, recovery or another operations session concurrently. Supply `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `TALLYMAN_ACCESS_EMAILS` and `ACCESS_SERVICE_TOKEN_ID` through protected environment inputs. The existing `DATAFORSEO_APIKEY_BASE64` secret is used only by `start`, after the complete gate and target checks. Keep it out of command arguments, configuration, receipts and logs. No command contacts the ranking provider directly; activated jobs use the ordinary Worker dispatcher and consumer.

Keep requests, evidence, provider captures and receipts outside the public checkout in mode-0700 directories and mode-0600 files. Output files are exclusive and cannot be overwritten. Public output contains fixed aggregate status only. The code-only verifier/API adapters used by tests are not CLI options; synthetic evidence cannot authorize the real command.

## Private inputs

The closed request has exactly `schemaVersion: 1`, `environment: "production"`, `approvalId`, `pilotConfig`, `keyword`, `outerPointIndexes` and `release`.

- `approvalId` is one reviewed lower-case slug, at most 32 characters. Reuse the same identity when investigating a result; a new ID is not a retry mechanism.
- `pilotConfig` is the confirmed full 7 x 7, five-keyword pilot configuration. Identity, geometry, search semantics and keywords must match the approved [reference](../../docs/design/contracts/pilot.example.json). Tighter supported limits remain effective.
- `keyword` is one of those five phrases. `outerPointIndexes` contains two distinct included perimeter indexes, such as `[0, 48]`. The centre is index 24. Coordinates and original indexes are preserved; a separate three-point configuration/series is created.
- `release` has exactly `commit`, `runId`, `runAttempt`, `artifactDigest` and the actual production `versionId`, matching the passed paused production release record and sealed artifact.

The Free-gate evidence is the complete private input accepted by the [gate CLI](../gates/README.md#quotas-and-review), with every referenced proof file intact. Preparation and activation re-evaluate it, verify all sealed bytes and require the identical source artifact. A saved report or a `passed` flag is insufficient.

The headroom file follows the gate activation quota schema, with `environment: "production"`: exactly `schemaVersion`, `environment`, `capturedAt` and every `QUOTAS` entry. Its timestamps are milliseconds. Usage must be current within one hour and include reviewed forecasts, at least 90 Queue operations for the three-job retry/repair envelope, plus D1, request and logging work. Unknown usage cannot authorize activation.

Provider verification uses two private files. This is a trusted owner capture of actual provider settings and pricing, not an independent API attestation. Do not invent values from the example price or substitute the application's ledger for provider-side enforcement.

The proof has exactly:

| Field | Required value |
| --- | --- |
| `schemaVersion`, `source`, `currency` | `1`, `"dataforseo_owner_capture"`, `"USD"` |
| `observedAt` | Actual observation in Unix seconds, within one hour |
| `limit` | `{capMicrousd, usedMicrousd, remainingMicrousd, scope, period, windowStart, windowEnd}` |
| `pricing` | `{endpoint, depth, tasks, maximumTaskMicrousd, maximumTotalMicrousd}` |
| `autoTopUpEnabled` | `false` |
| `outstandingCommitmentsMicrousd` | Reviewed upper bound for other charges consuming this same allowance |

The cap must be no greater than USD 1. Remaining allowance must equal cap minus used amount and leave at least 7,500 micro-USD after outstanding commitments. Scope is `account` or `credential`. Period is `calendar_day`, `calendar_month`, `fixed_window` or `non_resetting`; use the actual current window, with a null end only for non-resetting limits. Pricing is for `/v3/serp/google/maps/live/advanced`, depth 100 and exactly three tasks, with a positive maximum per-task price no greater than 2,500 micro-USD and a matching three-task total. A resetting provider limit never resets the application's cumulative development ledger.

The separate review has exactly `schemaVersion: 1`, `environment: "production"`, the same `approvalId`, current Unix-second `observedAt`, `proofSha256` over the proof's original file bytes, and these true observations: `limitResetReviewed`, `limitScopeReviewed`, `concurrentSpendReviewed`, `priceReviewed`, `autoTopUpReviewed`. Confirmed product decisions and provider terms do not need approval again; these fields record current operational evidence.

## Prepare, activate and contain

Preparation verifies the Free proof, production source/Access/Free/isolation, exact latest and active version, owned Queue, both pauses, zero Cron/schedules, no unrelated work, recovery state, CPU review and accounting. One guarded D1 transaction creates the separate immutable configuration, exactly three ordinary pending jobs, a 7,500 micro-USD reservation and a scope-bound approval. It leaves the business disabled and both stops active. Existing tighter caps, recovery holds, historical reservations and blocked slots remain effective.

```sh
umask 077
node scripts/calibration/cli.mjs prepare --apply --environment production --request /private/calibration/request.json --evidence /private/gate/evidence.json --artifact-dir /private/release/artifact --headroom /private/calibration/headroom.json --provider-review /private/calibration/provider-review.json --provider-proof /private/calibration/provider-proof.json --output-dir /private/calibration/prepared
```

Before activation, observe that earlier invocations have ended and refresh usage/provider evidence as needed. Activation re-evaluates the same Free evidence and exact untouched cohort. The 24-hour job deadline starts at preparation; more than 20 minutes must remain before activation. The reserve is not a delivery guarantee.

```sh
node scripts/calibration/cli.mjs start --apply --environment production --prepared /private/calibration/prepared/result.json --request /private/calibration/request.json --evidence /private/gate/evidence.json --artifact-dir /private/release/artifact --headroom /private/calibration/headroom.json --provider-review /private/calibration/provider-review.json --provider-proof /private/calibration/provider-proof.json --quiescence-verified --output-dir /private/calibration/started
```

The command journals before each one-shot secret/setting mutation, synchronizes only the Base64 credential binding and verifies its resulting version. It enables the hard switch while D1 stays paused, verifies source/CPU/accounting/cohort again, then enables only this business and clears the D1 pause atomically. It installs only the quarter-hour dispatcher. There is no weekly schedule, production-phase enablement, budget uplift, direct Live request or job reset.

After all three jobs are terminal, stop before inspecting the private outcomes:

```sh
node scripts/calibration/cli.mjs finish --apply --environment production --prepared /private/calibration/prepared/result.json --artifact-dir /private/release/artifact --output-dir /private/calibration/finished
```

For earlier containment use the same arguments with `stop` and a fresh output directory. Stop validates durable source/phase lineage before mutations, independently attempts D1 and Worker pauses, disables only this business and removes only its dispatcher Cron. It can operate after evidence expiry, a new alert or a tightened budget. It preserves pending, failed and unknown jobs and every held reservation. Neither command proves quiescence or approves launch.

An ambiguous response is never automatically replayed. Inspect private intent and durable journals; do not repeat preparation, secret writes, activation or paid work under another ID. After a confirmed enabled Worker journal, a later start failure attempts the same owned containment path and records whether it was confirmed. An unknown post-write version cannot be adopted automatically; before activation, the D1 pause remains the collection barrier. A partial stop reports incomplete containment and requires explicit investigation using the [operations runbook](../ops/README.md).

Review identity, coordinates, organic rank semantics, completeness, response CPU/size and actual charges privately. Unknown results remain unknown and paid. [#13](https://github.com/niobium-nz/tallyman/issues/13) separately requires reviewed calibration, actual post-release provider-limit verification, the production phase transition and the next future weekly slot. No receipt here authorizes those actions.

Run `npm run test:calibration` for local protocol/SQLite tests. These tests use synthetic API adapters and do not provide deployed or paid-provider evidence.
