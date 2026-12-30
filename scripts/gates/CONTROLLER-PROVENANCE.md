# Fixed staging controller provenance (source contract only)

This adapter performs no D1, Worker, Queue, private-evidence, provider,
deployment or workflow-dispatch operation. It does not authorize a phase. A
future reviewed controller must independently verify custody and held epoch,
prior native success and durable receipt, current target, owner admission,
headroom, quiescence, and the phase-specific preconditions. Recheck fresh
controller provenance at effect fences; the brand is an in-process evidence
binding, not a substitute for actual provenance or an authorization token.

The only prospective controller workflows are:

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

Qualification reuses the same native file and workflow/run/job/protection
checks while requiring its separate exact workflow identity. It cannot
produce a real gate controller brand or authorize any subsequent effect.
Its success output is exactly
`{"controllerQualification":"passed","gateAdmission":false}`; failures
report only a fixed categorical reason. File path, file read, payload, native
metadata, current named step and main drift failures stay distinct; no raw
error, URL, private value or ID is printed. A failed native qualification
means HOLD, not permission to weaken the real requirement. The future
effect-capable paths still require held-v1 and their exact own workflow
identities, live provenance and all separate gate evidence.
