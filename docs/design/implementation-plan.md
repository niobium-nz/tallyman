# Implementation plan and acceptance criteria

Status: approved MVP-first work plan, updated after owner review on 2026-12-29. MVP implementation is in progress. The local TypeScript Worker and React/Vite foundation is available; CI validates source, synthetic tests, builds and design contracts. No deployed gates or live collection have passed yet. The earlier Azure prototype has not been imported, ported or rerun here.

Implement against [the architecture](architecture.md), [detailed design](detailed-design.md), [operations plan](operations.md), [cost model](cost-model.md), and [contracts](contracts/). Each phase produces evidence before the next phase introduces a wider operating scope. Completing this document does not enable a schedule, create infrastructure or authorize provider charges.

## Recommended issue order

Start with [roadmap #1](https://github.com/niobium-nz/tallyman/issues/1), which defines the shared agent completion criteria. P0 is required for MVP; P1 follows MVP launch. Follow the dependency links before starting a ticket; numbered order is the default priority, not a requirement to serialize independent work.

| Order | Ticket | Priority | Depends on |
| --- | --- | --- | --- |
| 1 | [#2: Establish the TypeScript Worker and React/Vite foundation](https://github.com/niobium-nz/tallyman/issues/2) | P0 | None |
| 2 | [#3: Implement D1 schema, immutable configuration and phase-specific spending guards](https://github.com/niobium-nz/tallyman/issues/3) | P0 | [#2](https://github.com/niobium-nz/tallyman/issues/2) |
| 3 | [#4: Build the bounded DataForSEO adapter and synthetic quality fixtures](https://github.com/niobium-nz/tallyman/issues/4) | P0 | [#2](https://github.com/niobium-nz/tallyman/issues/2) |
| 4 | [#5: Configure Cloudflare Free resources, DNS, TLS and Access for the chosen hostname](https://github.com/niobium-nz/tallyman/issues/5) | P0 | [#2](https://github.com/niobium-nz/tallyman/issues/2) |
| 5 | [#6: Implement bounded scheduling, queue delivery and at-most-one paid intent](https://github.com/niobium-nz/tallyman/issues/6) | P0 | [#3](https://github.com/niobium-nz/tallyman/issues/3), [#4](https://github.com/niobium-nz/tallyman/issues/4) |
| 6 | [#7: Protect assets and implement the same-origin MVP read API](https://github.com/niobium-nz/tallyman/issues/7) | P0 | [#2](https://github.com/niobium-nz/tallyman/issues/2), [#3](https://github.com/niobium-nz/tallyman/issues/3) |
| 7 | [#8: Add repeatable CI, isolated staging and controlled production promotion](https://github.com/niobium-nz/tallyman/issues/8) | P0 | [#2](https://github.com/niobium-nz/tallyman/issues/2), [#3](https://github.com/niobium-nz/tallyman/issues/3), [#5](https://github.com/niobium-nz/tallyman/issues/5) |
| 8 | [#9: Deliver the latest-scan grid and honest result-quality dashboard](https://github.com/niobium-nz/tallyman/issues/9) | P0 | [#7](https://github.com/niobium-nz/tallyman/issues/7) |
| 9 | [#10: Implement pause, alerts, retention and safe D1 recovery controls](https://github.com/niobium-nz/tallyman/issues/10) | P0 | [#6](https://github.com/niobium-nz/tallyman/issues/6), [#7](https://github.com/niobium-nz/tallyman/issues/7) |
| 10 | [#11: Prove the integrated MVP fits Cloudflare Free and fails safely](https://github.com/niobium-nz/tallyman/issues/11) | P0 | [#6](https://github.com/niobium-nz/tallyman/issues/6), [#7](https://github.com/niobium-nz/tallyman/issues/7), [#9](https://github.com/niobium-nz/tallyman/issues/9), [#5](https://github.com/niobium-nz/tallyman/issues/5), [#8](https://github.com/niobium-nz/tallyman/issues/8), [#10](https://github.com/niobium-nz/tallyman/issues/10) |
| 11 | [#12: Calibrate three live points within the approved USD 1 development allowance](https://github.com/niobium-nz/tallyman/issues/12) | P0 | [#11](https://github.com/niobium-nz/tallyman/issues/11) |
| 12 | [#13: Release the private MVP and enable the first weekly 245-job scan](https://github.com/niobium-nz/tallyman/issues/13) | P0 | [#12](https://github.com/niobium-nz/tallyman/issues/12) |
| 13 | [#14: Add before/after comparisons, historical trends and safe CSV exports](https://github.com/niobium-nz/tallyman/issues/14) | P1 | [#13](https://github.com/niobium-nz/tallyman/issues/13) |

Suggested waves: foundation; then persistence/provider/infrastructure in parallel; then collector/API/CI as their dependencies complete; then UI/operations; then deployed validation; then calibration and launch sequentially. History and exports follow launch. The MVP ends with #13; #14 does not block it.

Agents should link their implementation and validation evidence to the assigned ticket, use synthetic local/staging transport, and ask only for genuinely missing secrets or new constraints. The owner-approved domain, singleton access, pilot settings, terms, retention, alert responsibility and no-independent-backup decision are already settled.


## Intended code layout

The issue roadmap above is the execution order for agents. Phases describe validation requirements, not a requirement to finish post-MVP features before launch. Implement the current grid, collection, security and operations first. Historical comparison, trends and CSV follow the MVP; their full contracts are retained for that later ticket.

Use React, Vite and TypeScript for the dashboard, with one TypeScript Worker implementing `fetch`, `scheduled` and `queue`. Share validated response types between browser and server. Prefer small modules and direct D1 SQL over a second server framework, ORM or orchestration service.

The following is the intended layout. Current source groups reusable persistence and provider modules under `src/db` and `src/provider`; worker entrypoints compose those modules. Deployment and operations work is tracked by the linked tickets:

```text
tallyman/
  cloudflare.config.ts          # Pinned cf CLI configuration and bindings
  package.json                 # Pinned scripts and dependency versions
  package-lock.json
  tsconfig.json
  vite.config.ts
  src/
    worker/
      index.ts                 # fetch, scheduled and queue entry points
      auth.ts                  # Access JWT checks and protected asset routing
      api.ts                   # Read-only handlers matching OpenAPI
      config.ts                # Validated settings and immutable series inputs
      scheduler.ts             # Auckland slot admission and bounded planning
      dispatcher.ts            # Durable delivery reconciliation and enqueue
      consumer.ts              # Claim, reserve, dispatch, normalize, commit
      maintenance.ts           # Bounded finalization and retention work
      db/
        queries.ts             # Indexed reads and atomic state transitions
        models.ts
      provider/
        contract.ts            # Shared transport and normalized result types
        dataforseo.ts           # Fixed endpoint, request shape and parser
        fixture.ts             # Synthetic transport used in local/staging
    shared/
      contracts.ts             # Runtime validation plus TypeScript types
      grid.ts                  # Stable coordinates and point identities
      scoring.ts               # Coverage, top-20 censoring and comparison
    web/
      main.tsx
      api.ts
      components/              # Selectors, grid, history, quality and table
  migrations/                  # Reviewed forward-only SQL migrations
  config/
    environments/              # Non-secret IDs and expected binding manifests
    profiles/                  # Approved public reference configuration only
  scripts/
    validate_design.py         # Current design checker
    bootstrap.ts               # Inventory, apply and read-back reconciliation
    apply_config.ts            # Owner-only validated configuration changes
    release.ts                 # Tested artifact promotion and release record
    smoke.ts                   # Private read-only deployed checks
    reconcile.ts               # Operator review of unknown provider outcomes
    calibration/               # Protected three-point calibration lifecycle
  tests/
    fixtures/                  # Synthetic provider data, never real history
    unit/
    runtime/                   # D1, queue and scheduler integration tests
    browser/
  .github/workflows/
    design-checks.yml          # Current document/contract validation only
    ci.yml                     # Added when application checks exist
    release.yml                # Added after safe staging deployment exists
```

Use the current Cloudflare `cf` CLI and `cloudflare.config.ts`, as selected in the architecture. Pin the actual supported CLI version and validate configuration against its types when implementation begins. Do not invent commands or translate old Wrangler examples without checking the pinned tool. Keep environment-specific secrets out of configuration, frontend builds and fixture data.

## Phase 1: foundations and local execution

Create the package, pinned toolchain, Worker entry points, static asset build, environment schema and migration runner. Turn [the SQL contract](contracts/schema.sql) into a baseline migration without changing its intended invariants. Import [the disabled pilot example](contracts/pilot.example.json) only through validated configuration tooling. Keep provider transport synthetic by default.

Acceptance evidence:

- A clean checkout installs from the lockfile, builds the browser and Worker, and passes type checks without credentials or cloud access.
- Local migrations create a fresh database; foreign-key checks and representative query plans succeed. An incremental migration test starts from the previous supported schema and preserves synthetic history.
- Invalid coordinates, keywords, grid sizes, duplicate point identities, budgets, schedules and identifiers are rejected before storage or enqueue. The pilot produces exactly 49 stable points and 245 planned jobs.
- Configuration changes that affect measurement semantics create a new immutable comparison series. Renaming a business without changing measurement inputs preserves the intended series according to the detailed contract.
- Local execution cannot accidentally select the live adapter. A development identity is available only in the explicit local mode; a production build rejects that mode.

Do not copy earlier simulated rankings into production tables as measured results. If the original prototype is later supplied, review its tests and algorithms as source material, then test any reused logic in this runtime.

## Phase 2: provider parsing and score semantics

Implement the fixed production DataForSEO Live request and a bounded response parser. External non-production integration uses DataForSEO Sandbox only, through the isolated [trusted integration runner](operations.md#non-production-provider-integration), and verifies only the dummy Maps response schema. It must not be treated as ranking or deployed CPU proof. Use synthetic fixtures that exercise the documented schema rather than snapshots containing real competitor data. Request depth 100, score organic positions 1 through 20, and enforce the configured 1 MiB response cap. Record minimal normalized provenance and discard the raw response.

The provider test matrix must include:

| Fixture or event | Required result |
| --- | --- |
| Paid listing before the target organic listing | Ignore `maps_paid_item`; use the target's `maps_search.rank_group`, not absolute position |
| Exact Place ID or configured CID target | Match only the configured identity rule; preserve the 20-digit pilot CID as a string |
| Similar business name or another branch | No fuzzy match and no accidental branch substitution |
| Target has valid organic rank 1, 3, 10 or 20 | Preserve the exact rank and correct threshold coverage |
| Target has a valid organic rank above 20 | Record a measured censored score of 21 under the contract |
| Target absent with valid organic coverage 1 through 20 | Record valid not-found/top-20 absence, scored 21 |
| Target absent with fewer than 20 usable organic ranks, duplicates or gaps | Mark insufficient or invalid measurement; no invented score 21 |
| Target found at a valid top-20 rank in a short response | Preserve that observed rank if the response otherwise meets the parser contract |
| HTTP 200 with outer/task error, missing result, wrong field types or malformed JSON | Classify failure/unknown as appropriate; no successful measurement |
| Empty response, response exceeding 1 MiB or timed-out response | Record explicit missing/unknown status; never automatically repeat the paid request |
| Search correction or unexpected settings | Preserve required provenance or reject incompatible semantics according to the detailed design |

Test literal percent and plus keyword encoding and explicit `search_this_area`, `search_places`, zoom, language, device and OS. Verify there is one task per Live call and no user-supplied endpoint or unapproved charge multiplier.

For a synthetic set containing ranks 1, 3, 10, 20, a valid absence and an error, scoring uses five valid observations with scores 1, 3, 10, 20 and 21. The error stays outside score denominators; completion remains five of six. Keep calculation and display precision consistent. Comparisons use matching point IDs and series settings, and disclose unequal coverage.

## Phase 3: durable collection and spending controls

Implement scheduling, bounded job planning, D1 state transitions, queue delivery hints and consumer execution. D1 remains authoritative when messages duplicate or expire. Use the queue settings and work-per-tick limits from [operations](operations.md); do not attempt all 245 provider calls in one invocation.

Use integration tests around actual database constraints and transactions, with a synthetic transport counting dispatches. Test observable guarantees rather than duplicating helper implementation:

1. Two concurrent consumers receive the same job. At most one obtains dispatch authority and one automatic provider call occurs. Duplicate terminal deliveries return without provider traffic or additional budget reservation.
2. Concurrent jobs compete for the final budget allocation. Atomic admission allows only affordable work under both the monthly cap and cumulative $1 development phase. Unknown outcomes retain reservations; a new month, deployment or calibration ID cannot reset development spend. Production is disabled until the protected release phase transition. Money uses integer micro-USD.
3. Inject failure before admission, after durable job creation, after enqueue, after claim/reservation, immediately before network dispatch, after dispatch, and after result commit before queue acknowledgement. Recovery preserves the documented state and never creates a second automatic paid attempt.
4. If a request may have reached the provider and the outcome is lost, the job becomes unknown/ambiguous. Expiring a lease does not erase the dispatch marker. Manual reconciliation cannot silently convert uncertainty into a free retry.
5. Lose or expire a queue message. A later bounded dispatcher tick redelivers eligible durable work. Replaying a message after completion does not repeat a paid request. Work beyond the collection window remains visibly missed/partial.
6. Set operational pause during planning and before dispatch. No new provider calls start after the consumer observes the pause; already dispatched calls may finish. The hard stop remains independent of deploy-time application defaults.
7. Repeat the same scheduled tick and deliver delayed ticks. One local weekly slot admits at most one scan. Test `Pacific/Auckland` daylight saving: Wednesday 12:00 is Tuesday 23:00 UTC in January and Wednesday 00:00 UTC in July. Test weeks on both sides of each DST transition, late-start expiry and a changed schedule.
8. Restore a database snapshot that predates already charged work while newer queue messages still exist. Keep the recovery barrier active, reconcile affected slots, and resume only permitted future work. Restoration must not cause paid replay.
9. Finalize a partially completed scan, then replay finalization. Counts and summary state remain correct and idempotent. Retention removes at most 25 eligible terminal jobs and 25 summaries per operations invocation, with audit cleanup separately capped at 100 rows. Preserve permanent reservations and unresolved paid evidence.

Acceptance is demonstrated by database state, dispatch counts, reservations and final API-visible outcomes for each scenario. Mock success-only tests do not establish these guarantees. Local tests precede a small synthetic concurrency and recovery exercise in isolated staging.

## Phase 4: private dashboard and API

Implement the MVP subset of [OpenAPI](contracts/openapi.json): businesses, keywords, scans, grid and status, with protected assets and same-origin requests at `tallyman.niobium.co.nz`. Show current/latest-complete grid, keyword selection, quality, coverage and freshness. Keep comparison, trends and CSV in the post-MVP ticket; unimplemented API routes return JSON 404 and have no UI controls. The grid and table work without a basemap.

Acceptance evidence:

- Anonymous, expired, wrong-issuer and wrong-audience identities are denied by the maintained Access JWT verifier. Signing-key failure denies access; valid key rotation recovers correctly. A bare identity/email header never grants access.
- The Worker runs authentication before protected asset serving. Root, nested SPA routes, hashed assets, MVP API and unknown paths are checked on the deployed hostname. Disabled service/preview hostnames do not expose an alternate route to data. Repeat these checks for exports when implemented later.
- Authenticated API responses are private and not stored in shared caches. Unknown API paths return JSON 404. Error responses reveal neither provider credentials nor raw provider data.
- Browsing, reloading, changing selectors and polling scan progress cause zero provider submissions and zero new spend reservations. Verify this with the fixture transport counter and ledger. Apply the same invariant to later comparison/export routes.
- Missing, insufficient and unknown observations have distinct labels and accessible text. They are never colored or scored as position 21. The UI shows valid-measurement coverage, scan freshness and partial completion alongside summary scores.
- Previous complete results remain visible when a newer scan fails. Incompatible-series comparison behavior belongs to the post-MVP ticket.
- Keyboard use, focus order, small-screen layout and a readable data table work without relying on pin color. CSV identifier and formula-safety checks are required when exports are added after MVP.
- Synthetic browser checks cover the MVP read flow and partial/stale states. External tiles remain disabled. Add a before/after case with the post-MVP feature.

## Phase 5: staging, release automation and Free-tier proof

Implement bootstrap reconciliation and the CI/CD sequence in [operations](operations.md). Provision separate staging resources with synthetic data, fixture transport and no DataForSEO credentials. Keep automatic production collection disabled. Test the exact built bundle that will be promoted; documentation-only changes continue to run design validation without deployment.

Release automation acceptance:

- Pull-request checks have no deployment/provider secrets. Trusted deployment uses pinned Actions and tools, least-privilege credentials, environment isolation and one serialized production release.
- Bootstrap reruns without unintended changes, refuses conflicting resource ownership/bindings, and produces a redacted read-back report. Staging cannot bind to production D1 or queue IDs.
- An additive migration is rehearsed from both an empty database and the prior schema. A failed smoke test keeps collection paused. Compatible Worker rollback and D1 restoration are rehearsed separately.
- Production promotion identifies the tested commit, artifact digest, Worker version, schema version and rollback target. Promotion does not rebuild untested application code.
- No provider call is used as deployment smoke validation. Authentication, static assets, health and existing-data reads supply the checks.

Cloudflare Free is a measured release gate, not a consequence of selecting small services. Exercise deployed `fetch`, `scheduled` and `queue` handlers using Cloudflare CPU telemetry. Include cold Worker execution, cold Access key retrieval and JWT verification, protected static routing, the maximum planned job batch, representative D1 reads/writes, and a synthetic DataForSEO response with 100 result items. Include near-1-MiB accepted bodies and over-limit rejection, with the same parsing and validation path used in production.

For each representative handler scenario, collect at least 100 invocations including cold executions where reproducible; retain aggregate CPU, wall-time, errors and D1/queue operation counts privately. Require zero CPU-limit exceptions and operation within the platform's Free CPU ceiling; no voluntary p95/p99 CPU sub-budget applies. HTTP API p95 of 5 seconds is advisory and not a standalone release blocker. Recheck actual Free plans and latest available account-wide request, Queue, D1 and logging usage with conservative forecasts using the [accepted risk-managed capacity criterion](free-capacity-acceptance.md), [capacity snapshot](account-capacity.md) and [cost model](cost-model.md). Incomplete counters alone are not a failure; reject known quota pressure, preserve uncertainty, prove bounded quota-failure deferral and representative actual load. Local timing and elapsed network latency do not prove CPU eligibility.

The [private gate runbook](../../scripts/gates/README.md#bounded-staging-activation-and-stop) provides paused synthetic preparation and bounded staging start/stop commands. Start verifies the sealed release, owner-reviewed quiescence and account headroom, then rechecks jobs, daily intents, budget, recovery and CPU review in one D1 activation transaction. A staging-only expiry bounds background work; cleanup removes only the owned dispatcher Cron. Stop verifies cohort exclusivity, durable profile/activation associations and current bindings/version before mutating anything, so a stale failed-start intent cannot stop a newer same-commit cohort. [Same-artifact restoration](../../scripts/gates/README.md#same-artifact-restoration-between-cohorts) establishes the next paused baseline without rebuilding, applying migrations or changing held accounting. These tools do not establish a deployed pass. Finish the actual workloads and their private evidence before closing #11 or injecting production provider credentials.

The [unpaid-claim repair setup](../../scripts/gates/README.md#genuine-unpaid-claim-repair-setup) uses 25 ordinary claims from the existing 100-job oversized cohort, with real 60-second leases and no extra reservations. It configures the profile before claiming, requires paused Queue delivery and fresh quiescence, and activates only after natural expiry. Repair activation reuses the verified profile and atomically checks its source journals; Cron is installed after activation so earlier maintenance cannot consume the intended repair workload. Runtime recovery records insert-only proof in the same transaction as the unpaid reset. [Controlled delivery resume](../../scripts/gates/README.md#resume-the-repaired-cohort) requires those exact recovery events, completed publications, current deployment/Queue ownership, CPU review, headroom and unchanged accounting before one delivery-pause change. It preserves the finite deadlines and requires over two hours remaining. [Scheduled workload records](../../scripts/gates/README.md#scheduled-workload-records) expose actual completed counts without claiming exhaustive operation totals. The collector derives their private proof through documented Cloudflare request-ID correlation; evaluation re-derives it from the raw capture. Missing completion evidence preserves the raw CPU/error samples without inventing idle work. First deployed captures must confirm that representation. The [remaining lost-hint probe](../../scripts/gates/README.md#remaining-lost-hint-probe) now has bounded arming, exact publication attribution, atomic original/legacy suppression and guarded post-ack evidence. Two-phase closure preserves the measured Worker version, pauses D1/dispatch/delivery and requires a fresh quiescence observation. The bounded read-only exporter preserves exact private source and closure journals. Collector and evaluator re-derive the oversized workload proof from raw telemetry and facts, accepting exactly 100 full provider outcomes plus the deliberate acknowledgement and supported duplicates; every invocation remains subject to CPU/outcome validation. Queue collection can derive the actual invocation count from a fixed unfiltered window, preserving duplicates and failures. Actual workload/CPU evidence still requires deployed checks. The owner-approved application recovery test is an actual isolated worker checkpoint/rewind/no-replay rehearsal; see [the recovery design](operations.md#practical-staging-recovery-rehearsal) for the difference from native Cloudflare evidence.

The [retention fixture builder](../../scripts/gates/README.md#retention-fixture-and-operations-capture) adds 50 explicitly aged, never-published unpaid jobs to the 345 submission jobs. All 395 jobs reserve 987,500 micro-USD under the unchanged cumulative $1 guard; Queue submissions remain 345, with a nominal 1,035-operation lower bound. Require observed remaining capacity in the fixture's historical budget month, including recovery offsets. Creation times remain current, all normal guards remain active, and an advanced recovery barrier must not be lowered. Five ordinary maintenance passes cancel and finalize the aged fixtures before the operations-only capture; its hourly branch cannot terminalize pending jobs. The fixture supplies two full 25-job/25-summary cleanup invocations and, absent other eligible history, 98 idle retention invocations. Record the actual mix rather than claiming 100 full batches or maximum audit/alert-branch work. The [protected retention commands](../../scripts/gates/README.md#protected-retention-commands) import once, establish a finite paused maintenance window, verify genuine terminal state, remove dispatcher Cron, and require a fresh quiescence review before operations-only capture. Source/profile/CPU and accounting assertions are retained with private receipts. Stop supports expired windows and already-deleted detail without refunding reservations. The collector and evaluator support scheduled operations captures; actual deployed evidence remains outstanding. Include these runtime limits in the same sealed artifact used for every benchmark scenario.

Finite measurements do not guarantee every future call fits. Set release rejection and runtime pause criteria for CPU-limit errors, response shape growth and quota exhaustion. If the gate fails, reduce work per invocation, simplify authentication/routing or parsing, and repeat only affected measurements. Reduce response depth only if top-20 completeness remains defensible. A paid plan, larger runner or new service is a separate owner decision; there is no automatic plan upgrade.

## Phase 6: calibrated production pilot

The owner has confirmed account selection, singleton membership, pilot settings, terms, retention, alert responsibility and the development allowance in [decisions](decisions.md). Do not ask for those approvals again. Before live calibration, request only the protected environment secrets that are still missing, complete deployment gates and verify provider-limit/reset semantics. Keep the cumulative $1 development guard active. Staging remains synthetic and credential-free.

Start production with the read-only dashboard and collection disabled. Verify the public listing identity and configured search settings. With the agreed paid allowance, collect one selected keyword at the centre and two outer grid points: three Live tasks, approximately USD 0.006 at the checked base rate, with USD 0.0075 reserved under the example's per-job reservation. Calibration consumes the same budget ledger as normal scans and uses a distinct calibration purpose/series so it cannot masquerade as the first full baseline.

Compare the three observations with same-time checks at the intended locations, or an independent grid tool where available. Confirm the correct branch, plausible geographic variation, organic rank semantics, sufficient depth and actual provider cost. Exact equality with a personalized consumer Maps session is not required; systematic identity or location differences must be resolved. Do not repeatedly resubmit uncertain tasks to make calibration look complete.

For calibration, leave the weekly `schedules` row absent. Under the accepted development allowance, the owner CLI creates the distinct three-point configuration and `manual:<approval-id>` scan, then temporarily enables the business, environment hard switch and D1 operational control. The normal consumer and all budget/deadline checks apply. After three jobs become terminal, restore the pause and hard stop before reviewing results. Do not introduce a calibration bypass around spending controls. Schedule calibration on a different UTC day from the first 245-job weekly scan, or explicitly review a revised daily cap.

The [calibration runbook](../../scripts/calibration/README.md) documents the implemented `prepare`, `authorize`, `start`, `finish` and `stop` controls. Preparation re-evaluates the complete Free evidence and creates exactly three paused ordinary jobs in one guarded transaction. Local authorization verifies private proof and binds the exact prepared/source state; the protected GitHub job consumes that authorization once to synchronize the existing secret while both collection stops stay active. Private proof files never enter public Actions artifacts. Activation then rechecks current production ownership, the confirmed synchronized version, CPU review, account headroom and provider limits before enabling this cohort. Durable phase journals prevent ambiguous writes from being replayed or an unknown Worker version from being adopted. Containment preserves every result and reservation. Local SQLite/collector tests cover these paths; actual deployed evidence and live calibration remain #12 work.

After passing calibration, promote the MVP and verify the private custom domain. Only after that production release, apply/verify the approved $20/month provider ceiling, enable production in the phase ledger and install the next future weekly slot. Keep the stricter $5/month application ceiling and daily caps. Enable one weekly 245-job scan for Mrs Bun Three Kings only. Acceptance requires:

- Admission within 30 minutes of Wednesday 12:00 Auckland time and completion within six hours under normal provider availability.
- Exactly 245 planned jobs, at most one automatic paid dispatch per job, expected reservations, and provider billing reconciled to recorded outcomes.
- No unexplained CPU-limit failures, cross-environment writes, authentication gaps or quota violations. Any unknown/partial result is visible and investigated before expansion.
- Correct grid, keyword selection and completion/quality summaries in the private dashboard. The first live baseline is labeled by its actual measurement time. CSV is post-MVP.

Review the next weekly scan to verify retained history and observe an ordinary operating cycle. Build historical comparison, trends and exports after MVP launch. Expand to another business, a larger grid or a higher frequency only after updating the capacity estimate and approved budget. Record actual maintenance effort and outstanding issues; do not claim a maintenance target has been met solely because the first scan succeeded.

## Completion evidence

The implementation is ready for routine use when the owner can follow the runbook to pause/resume collection, deploy a tested release, rotate credentials, identify unknown outcomes and restore data without accidental repeat charges. Keep a private release record containing the functional test results, deployed CPU/quota measurements, access checks, migration/restore rehearsal, calibration evidence and first weekly billing reconciliation.

The public repository may record that checks passed and link to source revisions. It must not contain credentials, user allowlists, raw provider responses, operational backups or real ranking history. Until these phases are complete, label the service as design, development or pilot according to its actual state.
