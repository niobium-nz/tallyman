# Fixed staging controller provenance (source contract only)

This adapter performs no D1, Worker, Queue, private-evidence, provider,
deployment or workflow-dispatch operation. It does not authorize a phase. A
future reviewed controller must independently verify custody and held epoch,
prior native success and durable receipt, current target, owner admission,
headroom, quiescence, and the phase-specific preconditions. Recheck fresh
controller provenance at effect fences; the brand is an in-process evidence
binding, not a substitute for actual provenance or an authorization token.

The only prospective **held** controller workflows are:

| Workflow path | Exact job | Exact running step |
| --- | --- | --- |
| `.github/workflows/staging-gate-epoch-claim.yml` | `epoch-claim` | Claim exact held staging gate epoch |
| `.github/workflows/staging-gate-phase.yml` | `gate-phase` | Execute exact held staging gate phase |

Both must be manual, current canonical main, attempt 1, one job, protected
staging custom exact main only, and use explicit `TARGET_ENVIRONMENT=staging`
and the existing protected `TALLYMAN_STAGING_GATE_HOLD=held-v1`. The event is
read from the native hosted runner's fixed
`RUNNER_TEMP/_github_workflow/event.json` only, matching
`GITHUB_EVENT_PATH`. No arbitrary path, command, input or URL is accepted.
The epoch event has no inputs; the phase event has exactly the fixed phase
string from the separately reviewed phase sequence. The future reviewed gate
phase workflow must declare `run-name: 'Tallyman staging gate phase: ${{ inputs.phase }}'`
and the claim workflow must declare `run-name: Tallyman staging gate epoch claim`.
The independent current native run `display_title` must exactly equal that
fixed expression evaluated for the event phase; no receipt-only association.
The qualification declares its own fixed `Tallyman staging controller qualification`
run-name and also verifies the native returned title. No provider or monitoring
credentials may be present. No private evidence or Cloudflare token is used
by this adapter; only the ordinary GitHub read token makes bounded native GETs.

GitHub documents the native event path and workflow dispatch payload fields,
and the attempt-specific workflow run and jobs read APIs:
[runner variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables),
[dispatch webhook](https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_dispatch),
[run-name syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#run-name),
[workflow runs](https://docs.github.com/en/rest/actions/workflow-runs),
[workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs).
The exact hosted runner internal event path and timely in-progress step
metadata are implementation assumptions, not documented availability guarantees.
A missing, queued, stale, mismatching or ambiguous named current step or
unsupported runner path must fail closed before effects; never infer the
current step from job status alone, fabricate metadata or retry a prior failed
attempt. Native runner metadata must be qualified in a separately reviewed
read-only setup before any effect-capable workflow. The protected hold is the
current job environment snapshot; this adapter does not claim to observe an
external hold-variable edit after that snapshot.

The native response is retained only in memory; the frozen result holds exact
controller commit, runId, runAttempt, repositoryId, workflowId, jobId, job
and phase. Use the branded object only in the trusted runner; explicitly
project the four-field controller identity for existing receipt contracts.
No raw webhook, token, identity details beyond required controller receipt,
or arbitrary server response is logged.

## Read-only hosted qualification

The separate `controller-qualification.yml` workflow is manual, current
canonical main, attempt 1, single protected staging job, shared serialized
`tallyman-cloudflare` group. It requires the existing **unclaimed-v1** hold
snapshot only. It uses only the read-only GitHub token, that hold metadata
and fixed staging marker, pinned checkout/setup actions and one fixed
`Qualify native controller provenance without effects` step. No inputs,
Cloudflare or Access credentials, private evidence token/pins, monitoring or
provider credentials are injected or admitted. No artifacts are created.

Qualification reuses the same strict prospective metadata parser, bounded
native GETs, token form, complete four reported start clocks and unique step
number, and repeated native identity/timing/environment projection checks
while requiring only its own exact qualification workflow/job/title/step.
Two complete matching observations and an unchanged synchronous environment
snapshot are required. Missing, partial or malformed reported start clocks,
ambiguous native/event JSON, or changing metadata refuse. The existing
workflow and credential boundary are unchanged. Success establishes the
availability and consistency of those reported metadata fields for this
actual qualification job only; a prior completed job's historical timestamps
do not establish their current in-progress availability.

It cannot produce a real held gate controller or prospective preclaim native
brand, establish the future preclaim retention step, or authorize any
subsequent effect. Actual retention, empty marker rows, owner review, metered
headroom, ingestion, physical quiet and admission remain separate.
Its success output is exactly
`{"controllerQualification":"passed","gateAdmission":false}`; failures
report only a fixed categorical reason. File path, file read, payload, native
metadata, current named step and main drift failures stay distinct; no raw
error, URL, private value or ID is printed. A failed native qualification
means HOLD, not permission to weaken the real requirement. The future
effect-capable paths still require held-v1 and their exact own workflow
identities, live provenance and all separate gate evidence.

## Prospective current unclaimed preclaim metadata (not deployed)

The separate `verifyPreclaimNative` process-local reader uses the exact
prospective preclaim path/name/run-name/job/step documented in the
[historical preclaim contract](RETAINED-PRECLAIM-STORAGE.md#prospective-native-historical-preclaim-association-not-deployed),
through one shared dependency-free constant. No such workflow is added.
It accepts only explicit injected GitHub read adapters, existing trusted
native context, fixed hosted event file, current protected main and the
same exact main-only protected staging environment. The first manual attempt
has no inputs; its delivered hold must be exactly `unclaimed-v1`.
Cloudflare, Access, private evidence, provider and monitoring credential
presence is refused at this native-only boundary.

The actual fixed native verification runs twice: exact current workflow,
attempt-1 in-progress run, repository/source/title, sole in-progress job and
exact named step, complete four reported start clocks and unique step
number. Both observations must agree on identity, reported start, environment
ID and branch protection projection; the synchronous environment snapshot
must remain unchanged. The fixed event is independently checked before and
after native reads. Bounded prospective native/event JSON refuses invalid
UTF-8, duplicate and escaped-equivalent keys, redirects and pagination.
No fallback, arbitrary target, retry or default transport exists.

Any future protected retention execution requires a separately reviewed
native-only fence with only the permitted metadata context, and a separately
authorized retention writer/transport with its own independent source,
target, hold, evidence and effect rechecks. The exact named retention step
must remain bound to the native readback; a differently named preflight
step would require a separate reviewed native contract and is not accepted
by this reader. A full evidence-writing process context containing forbidden
credentials does not qualify. Do not hide those credentials to obtain a
brand, use a different step as a substitute, or interpret this native-only
metadata brand as retention/effect authority.

The distinct `isVerifiedPreclaimNative` brand is not accepted by
`isVerifiedGateController` or held-phase/claim readers. Its private reported
start projection and categorical `effectAuthority:false` mean current native
metadata only: the delivered hold is a job snapshot, empty marker rows,
actual owner review, quota headroom, ingestion and quiescence are not
established. Separate reviewed protected acquisition/retention gates still
remain unavailable, as do actual workflow, writer, D1/Cloudflare operations,
hold transition, activation and provider effects. Existing held controller,
qualification and external hold status contracts are unchanged.

## Prospective strict held native readback (source design)

The current held entry `verifyGateController` is still weaker than the
already separately qualified native metadata seam. It issues only one
seven-GET native group and accepts an entirely absent start-time projection;
its current parser also does not select the strict raw-key/response checks.
`heldPreclaimReadiness` compares two returned public controller identities,
but that alone cannot detect native staging environment ID/branch-rule or
reported start drift across the groups. The held background coordinator uses
an unconditional same-native callback, and the claim envelope separately
compares only that public identity and available timing. None currently
establishes authority, but these are concrete gaps in the metadata source
that an eventual actual protected controller must depend on. Prior native
read-only qualification (including run 52780034499) established availability
of the strict projected fields for its own job only, not for a future held
workflow. Do not infer future metadata availability.

Extend the existing **fixed** private repeated native verifier to select
held, preclaim, or qualification only from their dedicated internal wrappers;
no caller-defined mode, workflow, path, URL, step, phase mapping or transport
fallback. Keep fixed held epoch-claim and gate-phase identities and all
existing protected main, single job/attempt, `held-v1`, event inputs, staging
scope and forbidden provider/monitoring credential checks. Require the same
bounded, nonempty, trimmed control-character-free GitHub token predicate
already used by strict qualification; do not change held credential access or
introduce a new credential. Reject extra wrapper argument names. Snapshot
and freeze supplied environment before the first asynchronous read; compare
it unchanged after each group. Each of two complete independent groups
must verify the existing exact seven read-only metadata routes, strict fatal
UTF-8 and duplicate/escaped-equivalent key handling, no redirect/pagination,
fixed native event before/after, exact protected source/title/sole active
job/named step, complete four reported start timestamps with valid ordering,
unique positive step number and explicit staging environment projection.
No missing start-time exception or default/inferred start time. Native
reported clocks do not establish actual acquisition, elapsed waiting,
physical quiet, external hold continuity or operational authority.

Both groups must match the exact current controller identity and private
strict projection (environment ID, branch rule/selector metadata and full
reported start coordinates). Only then publish the existing held controller
brand, preserving its identity shape and the existing separate reported-start
reader. Keep the projection private; add one fixed equality predicate for two
independently obtained distinct genuine held brands, comparing both identity
and projection. Use that predicate at the existing held readiness's before/
after native verification, held background candidate/readback pair and
coordinator comparisons, and the existing separately rechecked claim-envelope
controller association, retaining all other custody, source, timing and raw
receipt checks. A matching first native pair is not proof that later groups
or the entire operational interval were unchanged. Unclaimed preclaim,
qualification, delivered-hold status and historical terminal metadata roles
remain distinct and unchanged, including their no-authority dispositions.
No actual writer/phase workflow, owner proof, native dispatch, deployment,
recovery or changed ordinary release/restore hold admission follows.

Fictional regression scope: both fixed held roles pass paired stable complete
metadata, both old no-time and partial/invalid/duplicate-step-clock cases
fail; preserve existing exact identity and separate brand checks. Reject
ambiguous raw event/API duplicate/Unicode-escaped keys, redirect/URL drift,
pagination, invalid token/extra options, altered caller environment and
identity/environment/rule/timing drift between observations. Reject different
private projections in the existing held readback/claim/background pair even
when their independent public identities both match. Retain successful
qualification/preclaim/status and historical behavior, no real network or
private data in the tests. Independently review this exact design before the
implementation and then separately review/test the entire candidate source.

The local source implementation now uses this strict repeated projection for
both fixed held controller jobs and all listed direct consumers. Missing
reported starts refuse rather than returning a held brand. This is not actual
controller qualification or an operational admission; no native held workflow
has been run.
