# Durable capture output seam (source-only)

The existing manual local collector and Queue facts CLI remain unchanged
when explicit writer injection is absent. No environment variable/CLI flag
enables durable capture. No new capture or provider/Cloudflare call occurred.

The future fixed staging controller must invoke `captureProtectedScenario`
for exactly one captured scenario per native workflow run. It must first
rehydrate the complete fixed `FIXTURE_PHASE_SEQUENCE` prefix, verify current
held metadata and D1 claim, owned Worker/Queue/DB and real owner/headroom/
quiescence evidence, verify the actual native current first-attempt controller,
and open only its exact branded writer. The exact Cloudflare account and fixed
Worker must also match the resource identity retained in verified original
custody before a query. The writer predecessor is the prior
native-successful receipt, never another in-progress job. The old experimental
lazy multiscenario injected path is removed; local `collect.main` is unchanged.

Each writer must be genuinely branded, open and rooted at
`<private-output>/phase-evidence/<capture-phase>`. The fixed alias seam writes
raw Buffer or canonical pretty JSON to the phase's durable slot and awaits
independent immutable receipt/byte readback before exclusively materializing
`proofs/<sha256>.json`, `diagnostics/<scenario>.json`, `telemetry.json` or
`facts.json`. Each scenario now additionally mandates a separate private
`scenario-result.json` with original plan, normalized partial, workload state
and exact referenced hashes. A raw-only capture cannot finish. Missing/malformed
workload or incomplete query is a stopped native run retaining available raw
or diagnostic bytes, not a successful scenario or permission to retry.

`captureQueueLossFacts({…,writer})` retains the exact original facts bytes
under a distinct native `capture-queue-facts` phase. Only its genuine verified
retained brand from the same held epoch and its immediately preceding receipt
can supply the oversized scenario. The exact original closed from/to/version
and literal observed-count mode must agree before a query. There is no supplied
local facts fallback or duplicate durable facts write. `scheduled_operations`
also has an exact fixed plan from retained operations start and stop, the original
source and 100-hour interval. Other pilot, repair tick and fetch scenarios
still require their specific witnessed-window/actual-workload controllers;
protected collection refuses them before querying instead of trusting a caller
plan. This source does not create those missing live phases.

### Intended quarter-hour tick candidate (source only)

The separate staging-fixture diagnostic emits a bounded
`tallyman_scheduled_tick` record for the fixed collector Cron only, using
Cloudflare's documented [ScheduledController.scheduledTime](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)
in UTC milliseconds. It is a supplied intended tick, **not** actual start,
finish, completed work, quiet state, or permission. No production marker, no
business/provider/private identity fields, no dispatch/scheduling change. Existing
workload and Queue API logs stay unchanged. An absent/invalid marker or logging
failure never changes runtime behavior.

`deriveScheduledTickWitness` is a separate pure offline candidate reader
for dispatch/repair scenarios. It accepts exact canonical supplied raw capture
bytes with the matching digest plus an independently supplied first intended
tick, reuses the original complete native-record/workload checks, and
requires one exact marker per native request identity, exactly 100 distinct
consecutive 15-minute intended ticks beginning at that supplied reference.
String markers must exactly match the compact emitter bytes, so duplicate
JSON members or alternate encodings cannot be silently parsed. It rejects
missing/duplicate/foreign, shifted or malformed markers, retains
the complete raw evidence identity and uses only hashed invocation/event
references. A high CPU observation is not filtered or reclassified.
It does not establish actual capture-window boundaries, source/current
admission provenance, elapsed runtime, completed maximum workload, full
native custody, or successful CPU qualification. Old captures without
these markers remain valid for their existing narrow interpretations, not
this new candidate. Actual independently witnessed first tick, stable
closed observed version/time interval, native capture and held controller
are still required; existing `verifyFixedCapturePlan` refuses both
dispatch/repair scenarios unchanged. No new query, producer workflow,
effect path or gate authority.

The same shared fixed marker recognition also guards existing scheduled
completion, Fetch, oversized Queue and full-pilot Queue evidence readers.
Known structured native records retain their original shapes and the Fetch
native null restoration. Text evidence markers require an unambiguous compact
JSON representation; a complete marker mention in malformed, escaped, or
shadowed text must not disappear beside a valid record. Only actual valid
records contribute to the existing pure receipts. Ordinary unrelated logs
retain their prior behavior. Fictional full-population regressions verify
extra malformed candidates refuse without discarding any raw invocation or
changing acceptance thresholds. No query, permission or protected capture
path is introduced by this source check.



`recordProtectedCaptureSummary` is a separate native phase after all nine
scenario phases. It re-derives samples and supported scheduled/oversized
workload from every retained raw capture and the exact facts; it checks each
original partial and derived workload byte-for-byte, validates every fixed
plan again, and refuses duplicate invocation IDs across windows. The actual
current-clock seven-day window remains unchanged. It never fabricates cold or
ordinary Queue/fetch workload, operation, quota, deployment or control proof,
nor evaluates the deployed gate. No new query, live evidence or authorization
has been created by this source.

The phase writer’s own canonical private root is pinned by device, inode and
mode at construction and rechecked before/after context reads and every local
exclusive output. The alias root and parent are checked for canonical path, private mode and
directory device/inode identity both before durable storage and immediately
after its awaited readback. A replacement, symlink or mode change stops
without alias creation and marks this in-process writer failed; neither
finish nor replay is available. Exclusive private runner directories remain
a prerequisite; this is not filesystem isolation against a concurrent
privileged administrator.
