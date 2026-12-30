# Bounded private phase evidence writer (source-only)

This reusable transport contract is not wired to a protected runner,
owner action, provider or automated Cloudflare call. The existing fixture
JSON commands now have explicit optional branded transport injection; no
protected controller invokes it yet. The future **actual provenance
validator** must independently verify the held epoch, original custody, current
controller, exact private proof/claim and predecessor, fresh headroom and
quiescence where required, and return a genuinely branded context. The
writer's own brand identifies immutable transport methods only; it is not an
owner/epoch/proof brand. Its current explicit injected context verifier and
stores are test seams, not authority. Do not wire a callback returning a
boolean or a caller-provided receipt as proof. No global env, URL, shell or
caller-chosen storage path.

The fixed map covers named original fixture, retention and containment
commands' actual intent/profile/queue/results, plus per-scenario raw telemetry,
diagnostic/workload and aggregate captures. It is an inventory of candidate
fixed output layouts, not approval of phase sequence or controller admission.
Future reviewed controllers must bind one specific phase to its exact original
command and predecessor and account for conditional outputs (e.g. claimed
profile already exists); no choosing phases to retry failed steps. The
resource-global scope is the same first 32 hex characters of the independently
verified epoch target digest as original custody; full digest, exact held
claim digest, immutable original Release commit/run/attempt/artifact/bytes, exact original active version ID/raw D1 release record digest and custody-result digest,
controller commit/run/attempt1/public repo and predecessor receipt digest
remain in every private binding. No alternate source/version/run namespace.

A writer first checks fixed local and private remote slots are absent,
rechecks independently supplied exact context and durably creates/reads
`phase-intent.json` before making a local exclusive mode-0600 copy. Every
existing intent callback must await the corresponding `writeJSON` before its
own guarded effect. Results are immediately stored the same way. JSON bytes
are exactly the existing writer's pretty JSON plus newline; raw bytes are
unmodified. Small Contents bytes <=512 KiB use guarded create-only wrapper;
record bytes above that cap require the separately reviewed digest-addressed
`record` successor <=8 MiB. Raw telemetry uses its own digest-addressed kind
<=32 MiB even for small bytes. Each slot gets a separate small immutable
manifest with exact logical name, record only or telemetry type, binding,
size, SHA-256 and exact storage receipt, independently re-read before exclusive
local bytes and manifest. Large asset is uploaded only once; no blind adoption
or replay if matching digest already exists. Repeated identical large records
across slots need separately reviewed explicit existing-asset lineage, not a
generic reuse fallback. All ambiguous writes leave the existing durable phase
intent/partial state and stop; no output copy is done before durable readback.
Finish requires all required slots in order, rereads intent and every manifest
and byte receipt, immutable final result linking actual slot receipts and
exact controller and predecessor, then rechecks context/result before a local
copy. A future consumer must independently verify the controller's actual
native successful job/step, not merely a result that exists after final-fence
failure. No acceptance, replay, headroom, quiescence or fixture claim follows.

The exact private release and adapter identity are independently established
by original custody and proof validators before use. The new record kind is
a separate reviewed dependency; this draft intentionally does not alter the
pinned store or private-files module. No actual private store or phase
operation has run.

Restoration success requires separate fixed deployment-preparing, deployment-prepared, deployment-deployed, and deployment-passed slots in addition to its command intent/result. A valid deployment-failed state can be retained in its own terminal diagnostic slot only, never finalized as success. The future protected writer injection must cover the existing release deployment persist and initial restoration writeJSON(privateFile, record) at the exact pre/post-effect boundaries, not merely restoration outer intent/result. Do not overwrite deployment.json as durable evidence; a local convenience projection still needs separate review. The draft does not claim full coverage until that actual explicit wiring.

## Explicit command JSON injection

`phaseJSONWriter` binds only a genuine open transport, its exact phase and
private output directory, and a fixed approved JSON slot. Every existing
fixture preparation/claims/start/loss/resume/close/stop, post-pilot
Queue pause and retention command awaits the same writer at each existing intent/result and profile
callback. Undefined preserves the existing trusted manual local CLI's
exclusive file behavior; the future protected controller must require and
begin the actual branded writer, and finish only after the exact command's
success. This seam does not authorize a held epoch, owner assertion, cloud
mutation or subsequent phase. The restore/deployment persist and capture
raw/diagnostics paths still require explicit integration; no claim that
those are durable follows from this change.

### Explicit restoration injection (source only)

The existing validated staging restoration now accepts an optional in-process
phase writer bound to the exact validated pilot/oversized cohort's restoration
phase and private output root. It durably writes the outer intent and result
through the fixed helper. It supplies the release routine's restoration-only
durable record callback; the preparing append precedes the D1 restoration
claim, and each prepared/deployed/passed/failed append precedes both the
mutable deployment.json convenience write and the existing D1 journal
compare-and-swap. A failed/ambiguous callback is consumed, never retried,
and blocks subsequent deployment/smoke/completion; the existing idempotent
hard stop remains available. Ordinary staging and production release reject
the callback; the existing local restoration without a writer is unchanged.

Actual protected held restoration is still not admitted by this seam.
The existing held refusal, upload-origin confirmation, recovery lock,
source/stop/headroom/quiescence guards and exact artifact verification remain.
A future independently reviewed held/custody controller and true provenance
brand must establish admission before beginning this writer; no new workflow
or actual release/fixture effect is authorized.
