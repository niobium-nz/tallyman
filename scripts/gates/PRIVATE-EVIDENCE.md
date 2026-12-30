# Private evidence storage: isolated proof only

The manual **Private evidence storage proof** workflow is an optional storage
plumbing check. It is not a readiness gate, deployed fixture runner, CPU
measurement, replay, backup, or a new way to deploy. It does not change any
existing gate CLI or its local-file behavior. It is not run by the Release
workflow or pull requests.

## Authorized boundary

Before running it, independently verify the owner-controlled repository is
exactly `niobium-nz/tallyman.evidence`, initialized on `main`, **private** (not
internal), with only the authorized evidence readers/writers, no public
sharing, no Actions jobs (including on evidence commits), and no external app
that would copy evidence. The repository owner must keep it private throughout
capture, review and retention. Repository visibility is checked before each API
access; this is not a mechanism that can lock the repository's visibility
against an administrator changing it concurrently. No new service or spending
is implied.

Use a separately issued, short-lived (14 days maximum) fine-grained token
selected for **that one repository only**, with repository Contents read/write
and GitHub's required Metadata read. No Actions, administration, workflow,
organization-wide, or Cloudflare permissions; no production, Access, or
DataForSEO secrets. The owner must independently verify actual token scope,
expiration and repository access, then supply it only as the protected public
source repository staging-environment secret
`TALLYMAN_GATE_EVIDENCE_TOKEN`. The adapter does not prove the scope of a
presented token. Do not paste it into chat, local logs, or a workflow input.
Never export/copy existing staging credentials. If the selected repository,
branch rules, token, environment or access policy cannot meet this boundary,
stop; do not relax a guard or ask for a larger token.

The workflow allows only a new manual run on exact current main in the
existing staging environment with the exact main-only branch policy. It shares
the existing release concurrency group. The ordinary GitHub workflow token is
read-only (Contents read and the job's Actions read) and used to verify that context; the separate evidence token is only
used against the exact private repository. No arbitrary inputs, dependency
installation, artifact upload, cloud calls, or provider credentials. Only the
fixed fictional bytes and run-derived path
`gate-evidence/v1/proof-<runId>/fictional-storage-proof.json` are written. This
one harmless file is retained; no delete or cleanup operation is provided.
Re-running the same run attempt is rejected. A failed or ambiguous write
requires independent inspection of that exact run path, not a retry, new
attempt, overwrite or deletion. Public output is only a categorical proof
status and `validation_gate:not_evaluated`.

## Why Contents first

[GitHub Contents REST API](https://docs.github.com/en/rest/repos/contents)
allows fine-grained access via Contents read/write; updating an existing file
requires its blob SHA. Use an explicit `main` create request with no update
SHA, demand HTTP 201, and refuse pre-existing paths. No returned raw download
URL is followed. Our bounded proof accepts only small files (1 to 512 KiB),
well below the documented 1 MB limit for full content responses. The
512 KiB limit leaves space for inline base64 and metadata within the
adapter's 1 MiB response bound. All calls use the literal HTTPS REST host
with redirects rejected; the token goes nowhere else. The adapter verifies
exact owner/name/private visibility, User owner type and stable numeric repo and
owner IDs, initialized main, file path/type/name/size, git blob SHA-1, returned
commit SHA, canonical base64 and independently calculated SHA-256. It reads
the file at the exact returned commit and at current main before issuing the
receipt. The proof uses a second adapter instance to restore the actual
stored bytes, then compares against the original fictional bytes. Local
temporary files are exclusive and mode 0600, with a private temporary
directory and cleanup. This proves a small-file write/readback in the same
run if the actual protected proof later passes. It does not yet prove
cross-run receipt retention, branch lifetime, all evidence sizes, or all-phase
crash recovery. Git commits are not a tamper-proof archive against repository
administrators.

[GitHub Release Assets REST API](https://docs.github.com/en/rest/releases/assets)
also permits fine-grained Contents write, accepts binary and provides an
asset size/digest; however it uses a separate upload hostname and download can
redirect. Duplicate filenames fail; a failed upstream upload can leave an
incomplete starter asset. [GitHub release limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)
permit individual assets under 2 GiB. It is a possible alternative for large
evidence with separately reviewed fixed release identity, size/digest/readback,
and an audited first-party redirect strategy that never forwards the token
to the storage URL. This proof uses neither release assets nor redirects. The separate
[large evidence proof](PRIVATE-LARGE-EVIDENCE.md) is source-only until
explicitly qualified; it does not wire any gate or alter this proof.

A large object cannot be silently truncated or reported as durable by this
small-file proof. Current sealed artifact allows up to 100 MiB across 2,000
files (per file 20 MiB); telemetry includes up to 5 pages, 8 MiB/page and
32 MiB accumulated, and some private JSON/readback snapshots can be several
MiB. A future review must settle either an exact bounded shard-plus-manifest
protocol or private release assets, with exact byte reconstruction and final
manifest committed/read back before a dependent effect. Repository size/rate
budget and access must be qualified; Contents Git history grows and is not
free unlimited general backup storage.

## Future gate wiring: audit and strict boundaries

No gate callsite has been connected to this adapter. A future *fixed* runner
must use one exact reviewed cohort/source/artifact identity and UTC phase
plan, canonical private root and deterministic non-user-controlled paths,
exclusive local files and verified immutable remote receipts. It must restore
all required inputs before executing the phase and refuse missing, changed,
partial, ambiguous or conflicting receipts; stage and source currentness,
pause/readback, quota, CPU and all existing gates remain mandatory. Before
each existing remote mutating step, **await successful private write and
independent remote readback of its exact intent bytes**. After effect, persist
the result immediately, with no retries on ambiguous outcome. Do not replace
the existing D1 durable journals. If an operation may already have happened
and its receipt cannot be proven, stop further progression, inspect original
journal/real state under the documented recovery procedure; storage failure
does not authorize removal of safety pauses or an unverified mutation.

Audit of current write sites:

| Source | Private records that need explicit durable wiring |
| --- | --- |
| `plan.mjs`, `cli.mjs` | plan and private evaluation report |
| `prepare-fixtures.mjs`, `prepare-retention.mjs`, `loss-probe.mjs` | intent before mutation; result afterward |
| `prepare-claims.mjs` | outer intent, profile intent/result callbacks, claim intent before SQL, final result |
| `start.mjs` | outer intent, profile intent/result, claims profile and final activation result |
| `queue-control.mjs` | exact queue phase intent/result callbacks |
| `resume.mjs` | outer and exact queue intent/result, final result |
| `close-queue-capture.mjs` | outer begin intent, database result, Cron intent/result, queue intent/result callbacks, begin result; separate finish intent/result |
| `stop.mjs` | stop intent/result; retain actual quiescence evidence (not just an intent) |
| `restore-artifact.mjs` | original sealed artifact and release identity, restore intent, result, snapshot verification; no rebuild/reseal substitution |
| `retention-window.mjs` | each distinct phase's outer intent/result, profile intent/result, operations window and restoration records |
| `capture-queue-facts.mjs` | exact immutable captured facts |
| `collect.mjs` | raw proof bytes for supplied facts, each telemetry capture and derived workload proof (three direct exclusive writes outside `writePrivateJSON`), per-scenario diagnostic JSON on failure and final telemetry bundle |
| operator-supplied evidence/control/quota sources | original private headroom snapshots, release/rollback evidence, owner-login and Time Travel controls, raw source and final evidence manifest; these cannot be synthesized by a storage adapter |

Connecting only `writePrivateJSON` is insufficient: the raw proofs, sealed
artifact, output directory and non-CLI private inputs have independent
integrity and recovery requirements. Future code must preserve exact bytes
and ordering, not trust directory names or automatically mark an existing
remote object successful. The runner must retain the prior original commit
and verified receipt chain via an independently reviewed cross-run protocol.
The isolated proof leaves all gate prerequisites and acceptance **open**.

## One-time initial Queue pause journal: source-only foundation

The new initial-pause journal builds on the Contents adapter, explicitly pins
repository and owner numeric IDs from independently verified storage proof, and
uses fixed target-derived paths `cohort-<sha256(target)[0:32]>/initial-queue-pause/intent.json`
and `result.json`. The private target envelope includes the owned staging account,
Worker and Queue identities. The path is independent of checkout, source release,
runner attempt, date, local directory and cohort name, so another release cannot
choose a fresh path after an ambiguous one-time initialization. The source
release/version and exact original private intent bytes are bound into each
record; a verified immutable intent receipt is linked in the result.

The existing local CLI has no new option and now refuses omitted Queue
metadata without this future protected runner. Only module-branded, frozen journal instances produced by the exact constructor are accepted; arbitrary/no-op callbacks or wrappers do not qualify. The constructor requires an actual verifier-branded, frozen small-proof result for the exact current source commit and a mandatory pre-effect verification hook. The repository/owner IDs derive from that verified proof, not free caller metadata. The brand is a local provenance check, not a substitute for actual retained proof, native protected context, exact current active release, or independent pre-effect readback. The in-process initializer
awaits exclusive local intent and remote create/readback from separate adapter
instances then rechecks result-slot absence, runs any explicit trusted pre-effect verification hook, and rechecks absence again before proceeding to fresh unchanged Worker/Queue checks and at
most one restrictive PATCH. After independently verified explicit true and
unchanged controls, remote result is retained before its local convenience
copy. A storage conflict/denial/ambiguous response or invalid receipt stops;
no second write, automatic retry or replay is allowed. It does not authorize
resume, adoption, other phases, quiescence or fixture activation.

The narrow fixed initial-pause workflow is a separate manual protected operation, disabled in practice until the independently verified pin exists. It must verify the actual small storage proof, original exact passed release and
private repo/owner IDs, canonical source, serialized staging operation,
protected credentials, private access and all current safety checks. Only then
may it construct this journal and call the one-time initializer. The private readiness collector checks exact current main and the active passed staging release, successful same-run build/staging/production jobs, the original artifact metadata, omitted Queue pause, paused/idle and zero unreviewed/unknown/alert state. The post-intent hook verifies the same exact protected source, retained proof bytes and pins, private source/target/Queue snapshot, and the durable intent itself before the sole effect. If current main changes only after an effect, the actual durable result is retained subject to exact Queue/Worker/control readback; no new source operation or retry is inferred. Existing
ordinary explicit-boolean pause/resume remains strict and unmodified.
