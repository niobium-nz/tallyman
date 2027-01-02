# Retrospective two-role preclaim telemetry association (not admission)

This source-only helper `associateRetainedPreclaimTelemetry` accepts only a
genuine retained original custody brand and genuine current-tip preclaim
storage or historical preclaim metadata association brand from the existing
readers. The exact target digest, private repository/owner, original custody
result receipt and pinned current private main must agree. The current-tip
brand still requires its original result at the branch tip; the historical
brand preserves its later-history semantics. No new Git records, altered
five-record chain, or epoch contract are introduced.

The two byte-origin semantics already established by the held-background
observation producer are SHA-256 of first and second raw telemetry bytes.
The helper takes their distinct digests from the exact branded quiescence
record, not caller input, and derives the only two allowed fixed role names
(`firstRaw`, `secondRaw`). It requests the existing bounded native asset
inventory at the exact original custody release ID and requires complete
nonpaginated unique names and IDs, and the exact original archive anchor
metadata. Each expected name is the existing content-addressed
`telemetry-<sha256>.bin`. No new path scheme, release, opaque ID, capability,
or arbitrary lookup. The observed native asset ID, size, digest, uploader,
type, and exact URL are checked before either download; the two asset IDs
must differ.

With an explicitly injected private read adapter and existing token,
the unchanged `createLargeEvidenceStore.get` then independently validates
the pinned repository and exact original draft, inventory, asset and full
download before/after, including its existing credential-stripped approved
CDN policy. No new redirect route or default network exists. Exact bytes,
size and SHA-256 are independently checked; current private main remains
pinned and the complete bounded inventory must repeat unchanged except the value of
GitHub's documented top-level release-asset `download_count`
([release asset API](https://docs.github.com/en/rest/releases/assets?apiVersion=2022-11-28#list-release-assets)).
Our binary reads may themselves alter that counter. When present at either
inventory fence it must be a nonnegative safe integer (not negative zero);
presence/absence must match per asset. Only that value may differ, including
for other assets in the complete inventory. The documented example does not
guarantee monotonic readback, so counter direction carries no authority.
All other metadata, including unknown/nested fields, timestamps, membership
and order must repeat exactly; no other value or presence is ignored. A distinct
process-local brand and fixed-role getter return private defensive copies;
no raw bytes appear in the proof object itself.

This establishes only retrospective agreement between the referenced
content digests in retained Git records and private asset bytes observed
now. Draft releases remain mutable (`immutable:false`); no historical
presence, uninterrupted storage, asset immutability, historical ID, upload
time, exact observation meaning, acquisition identity or causal event time
is proven. Distinct bytes are not proof of two actual native captures.
Existing prior historical metadata checks are not upgraded. Do not treat
these bytes as real metered usage, complete raw-role preclaim association,
actual owner review, physical backlog/quiet or ingestion finality. The
legacy v1 external digest-reference slots total 22: twelve quota proof digests,
one forecast-receipt digest, eight quiescence digests (before, after,
first raw, second raw, ingestion witness, ledger, Queue configuration
and Worker configuration), and one review-authority receipt digest.
The two raw telemetry roles are the only associations here, leaving
20 other slots unresolved. The fixed empty-marker digest is a canonical
internal predicate; source/target and internal receipt-chain digests
are existing linkage checks, not additional external-role slots. In
particular a digest of receipt bytes is not interchangeable with the
digest of the receipt's referenced observation. No unknown semantic role mapping,
writer, workflow, credentials, provider, claim or effect authority.

Focused fictional tests cover current/historical brands, copied bytes and
receipts, exact roles, forged brands, identical digests, incorrect pinned
main, missing/wrong-kind roles, duplicate IDs/names, private draft and
anchor mismatch, metadata size/digest/uploader, full corrupt bytes,
pagination, oversized and duplicate-key metadata, denied routes, unsafe
redirect, later inventory drift, and branch drift. Original preclaim suites
remain unchanged. No actual API call or activation was performed by this
source-only development.

## Proposed next three byte-role contracts (design only)

The five-record schema already names `forecastReceiptDigest`,
`beforeReceiptDigest` and `afterReceiptDigest`, but no actual retained producer or association reader
currently establishes their exact original receipt bytes. The following is a proposed
prospective contract for independently reviewed source work, **not** an
interpretation of existing records or a claim that these three roles are
associated. The current two-role reader, 20 unresolved slots and all
admission/operation refusals stay unchanged.

Use the existing bounded private `record` content-addressed asset kind for
these small canonical records, not the existing `telemetry` kind used for
raw queries. Each prospective record is exact UTF-8 pretty JSON (two-space
indentation and trailing LF), with closed fields and producer-fixed field
order. The outer SHA-256 always identifies the complete receipt bytes, never
the digest of one referenced input or a GitHub asset ID. The same existing
preclaim binding from `preclaim-record-contract.mjs` must be included in
each receipt, match the independently read five-record binding exactly,
and remain linked to the original custody and distinct preclaim native
identity. A retained receipt may be privately associated by content only;
a reconstructed object, matching digest or result label is never a
replacement for the original bytes, actual producer or native evidence.

### Forecast receipt

Proposed exact outer fields: `schemaVersion:1`, `role:forecast`, `binding`,
`forecastSha256`, `forecast`. The `forecast` field is the exact candidate
object already defined by `derivePartialFreeHeadroom` in
`partial-free-headroom.mjs`: schema version, source, target/source commit,
observation time, `forecastProofSha256` and the twelve fixed quota rows.
`forecastSha256` is the digest of the canonical original forecast input
bytes, not of the outer receipt. Require all twelve exact unique quota IDs
and scopes, positive safe-integer projected additions as the existing
partial helper does, the existing minimum 7,350 Queue operations for 245
jobs, exact per-ID agreement with the retained headroom record, matching
source/target, and the existing one-hour/current-UTC-day rules from
`validateHeadroom`. The proposed `headroom.forecastReceiptDigest` then
refers only to the outer receipt. This extra envelope is proposed to bind
the existing forecast bytes to the particular preclaim, not to change
the accepted forecast or quota policy.

The nested existing `forecastProofSha256` remains a distinct underlying
measurement-proof reference, whose actual producer and byte semantics
are not defined here. The existing candidate string
`owner_reviewed_measured_forecast` is not proof of a review, measured
amplification, or a current entitlement. A planning estimate (including
the intentionally optimistic assumption) cannot be used as this measured
input. Actual measured D1 amplification, daily metering coverage and the
separate independent owner review are still required; this proposal does
not produce any of them.

### Before/after control readback receipts

The existing `unclaimedPreclaimReadback` supplies a distinct in-process
brand after two matching closed fact groups and repeated native checks.
`coordinateUnclaimedBackgroundCandidate` calls it three times: before the
33-minute wait, after that wait but before the two raw queries, and a final
recheck after the second capture. The original coordinator retained only the
first/second raw bytes and time references; those historical outputs cannot
be used to reconstruct control receipts.

Proposed exact before fields: `schemaVersion:1`, `role:before_readback`,
`binding`, `observation`. Proposed exact after fields:
`schemaVersion:1`, `role:after_readback`, `binding`, `observation`,
`finalObservation`. Each observation has only `completedAtMs`,
`monotonicElapsedMs`, `reportedStepStartedAtMs` and `facts`. Copy the
already validated fixed facts projection from each genuine unclaimed
readback, with exactly `controls`, `counts`, `phases`, `months`, `rows`,
`originalReleaseRaw`, `stableQueue`, `bindings`, `logging`; no native
environment projection, credentials, owner/client metadata, raw adapter
responses or new endpoint/target. Preserve the exact existing closed
validation and private scope. The reported step start comes from
`readPreclaimReportedStart` of the corresponding genuine controller;
completion and monotonic elapsed are the original supplied coordinator
references, not an inferred independent clock or runtime timestamp.

A future source-only producer must keep these exact three independent
branded readbacks privately until the complete existing coordinator
sequence succeeds, with defensive copies and the existing same-native
and same-facts requirements. Only then can it project the before and
after receipt candidates. The proposed second receipt deliberately binds
both the post-wait and final recheck to the single existing after-role
slot. No fourth observation or new external digest slot is proposed.
Compare all three full fact projections for equality, not just selected
pause fields; never substitute a held-controller brand, reuse an earlier
brand, or admit a serializable assertion as a genuine readback.

For a future newly produced record only, propose
`quiescence.observedAt` = before completion reference and
`quiescence.capturedAt` = final completion reference. The raw capture
window must match before/after completion references and the existing
two-query/final-recheck sequence. Preserve the coordinator's current
clock/order constraints, including the exact supplied wait, raw capture
and final recheck ordering; the separate one-hour preclaim-to-claim
contract is not extended by its 75-minute diagnostic limit.
`beforeReceiptDigest` and `afterReceiptDigest` refer to the whole
respective receipt, not the identical underlying facts, individual
readbacks or the raw telemetry data. Distinct role and time references
make role substitution refuse even where the facts are identically
paused.

### Isolated before/after candidate projection (source only)

The separately named `readUnclaimedBackgroundControlReceiptCandidates`
now projects exactly the proposed before/after formats using only the genuine
completed, unclaimed coordinator object. The same private WeakMap retains
the three already frozen in-process readbacks after all existing checks
succeed; the held coordinator and old raw-capture getters remain unchanged.
The new getter rechecks genuine distinct brands/native identity, equality
of all fixed facts and the supplied reference clocks against the existing
coordinator result. It emits fresh bounded canonical private bytes with
distinct role-specific digests; callers cannot supply or select a role,
clock, fact, binding or historical receipt. No extra acquisition, wait,
query, writer, transport or native capture is added. Fictional fixture tests
check exact field order/binding, role and final-recheck distinction, byte
digests, defensive copies and rejection of cloned or held candidates.
The five-record schema is not populated and no retained slot association
is established.

### Isolated forecast envelope/link candidate (source only)

The pure `derivePreclaimForecastReceiptCandidate` requires the genuine
completed unclaimed coordinator and separately supplied exact canonical
forecast and headroom candidate bytes/digests, plus the supplied reference
time. It derives the binding from the already genuine before/after
projection, constructs the proposed outer receipt without selecting a
caller role and checks its hash against the existing headroom candidate
field. It reuses the existing full quota arithmetic/freshness/current
UTC-day validation, the forecast source/target, complete unique twelve
positive additions, exact per-ID agreement, fixed 245-job/7,350 Queue
reserve, and the existing candidate source/coverage labels. The underlying
measurement-proof digest, original forecast-byte digest and outer receipt
digest remain distinct. Invalid, duplicate, altered, partial, optimistic
or mismatched supplied records refuse this candidate.

This helper only checks supplied fictional/candidate byte and shape
relationships. No actual origin, meter, owner review, retained attachment,
current headroom or admission is established, even if candidate strings
say measured or reviewed. It returns a fresh canonical candidate buffer
and explicitly false qualifications. It is not called by any retained
reader, epoch, admission, workflow or controller. No producer, credential,
network, storage or actual observation is added. The actual measured
forecast and independent review remain unresolved.

### Proposed Queue configuration receipt (design only)

The next narrow unassigned `quiescence.queueConfigDigest` slot has a
concrete prospective source: `ownedPausedQueue` in
`held-preclaim-readiness.mjs` already verifies fixed owned Queue and
consumer metadata and returns its separate, exact `stableQueue`
projection. The three genuine unclaimed coordinator readbacks must
agree on that projection as part of their full facts equality. Unlike
a backlog observation, this projection establishes only the candidate
configuration shape.

Propose exact canonical private record fields: `schemaVersion:1`,
`role:queue_config`, `binding`, `beforeReceiptDigest`,
`afterReceiptDigest`, `stableQueue`. The binding is the same exact
prospective preclaim binding; the two digests refer to the complete
before/after candidate receipt bytes, not the underlying raw telemetry.
Copy only the already validated fixed `stableQueue` projection: its
schema version, target, Queue identity/settings/producer and optional
jurisdiction, and single normalized consumer identity/settings. Require
the three projections in the before, after and final observations to
match exactly, including target and consumer identity and the presence
of optional jurisdiction. Use the existing validated binding and genuine
source-derived receipt pair, not a supplied projection or new lookups.

The proposed `queueConfigDigest` refers to the complete canonical
role-specific receipt (existing private `record` asset kind). This is
a distinct link to the configuration projection, **not** another
independent observation or the hash of the raw provider envelope.
Notably `ownedPausedQueue` already checks `delivery_paused:true` during
each read, but its normalized output deliberately retains only the
other settings. Do not manufacture a pause flag in the projection or
infer physical Queue emptiness, continuity, zero inflight work,
ingestion finality or actual elapsed chronology. The original readbacks'
existing strict pause/control checks remain required and unchanged.

This is a proposed future role definition, not a new interpretation of any
historical digest. The pure isolated `derivePreclaimQueueConfigReceiptCandidate`
now constructs bounded canonical candidate bytes from the genuine completed
unclaimed coordinator only, with exact before/after receipt digest links,
scope, closed stable projection and defensive fresh copies. Fictional tests
verify optional jurisdiction, absence of the pause flag, identical projection,
digest links, no extra adapter calls, and rejection of cloned/held candidates
and caller scope/role substitution. Actual retained provenance and owner
review remain separate; all actual pause/quiet/ingestion/authority flags
remain unevaluated/false. No new query, retention writer, access, actual
record association, gate or effect path is implemented or authorized.

### Proposed Worker configuration receipt (design only)

A second concrete configuration projection already exists in
`readClosedFacts`: `bindings` returns the exact sorted closed staging
bindings (optional assets binding only) and
`verifyStagingInvocationLogging` returns its bounded categorical logging
result. All three genuine unclaimed readbacks must match these projections.
The proposed prospective `workerConfigDigest` role binds exactly those
two source fields and no additional provider metadata.

Propose canonical private record fields: `schemaVersion:1`,
`role:worker_config`, `binding`, `beforeReceiptDigest`,
`afterReceiptDigest`, `bindings`, `logging`. The binding retains the
existing target, source version/commit and original custody. The two
digest links identify complete before and after candidate receipt bytes;
the after receipt already includes the final recheck. Require equality
of all three bindings and logging projections including optional assets
binding presence and exact order. Maintain existing closed readback
checks; no caller selection of Worker, version, binding, logging,
identity or scope. The whole role receipt's SHA-256 (existing private
`record` kind) is the proposed `workerConfigDigest`, not the digest of
either underlying projection or a second independent native observation.

The existing source separately checks actual readback response shape,
ownership/tag, hard-off/secret-name inventory, current sole active version
and latest version/binding equality before returning the projection. The
receipt does not manufacture unretained raw settings, service metadata,
version metadata or a new assertion that those conditions held continuously.
The logging result explicitly says `acceptance:not_evaluated` and
`externalSinkReadback:none_reported`; it is not measured ingestion
completeness, actual CPU, traffic, quiescence or proof of never exporting
logs. Binding text is limited to the already validated source fields;
no credentials, owner/client context or other raw response.

This is a prospective source-review choice, not a historical role
association. The isolated pure `derivePreclaimWorkerConfigReceiptCandidate`
now uses only the genuine completed coordinator's fixed readback receipts
and emits fresh bounded canonical candidate bytes with role-specific
digest. It preserves the exact closed sorted binding names and shapes,
source/target linkage and categorical logging projection. Fictional tests
exercise optional assets presence, exact links and projection, no extra
adapter calls, fresh copies and cloned/held or caller scope substitution
refusal. Actual retained association, native evidence and owner review
remain unresolved; no actual configuration, quiet, ingestion or authority
is inferred. No new capture, query, storage, access, controller or effect
path is implemented or authorized.

### Six prospective quiescence candidate links (source only)

The pure `verifyPreclaimQuiescenceCandidateLinks` closes a separate
candidate consistency gap: the existing quiescence record contract
names the external digest fields but its shape/link validation does not
derive those individual candidate bytes. Given the genuine completed
unclaimed fictional coordinator and exact canonical supplied quiescence
candidate bytes/SHA-256, this helper checks the existing closed record
shape, exact derived binding, marker digest and proposed before/final
reference times. It independently hashes the six known candidate
outputs (whole before/after receipts, raw first/second captures, Queue
and Worker configuration receipts), requires distinct role digests
and exact corresponding fields. No role selector or caller-supplied
underlying projection is accepted.

The remaining `ingestionWitnessDigest` and `ledgerDigest` are only
required to be syntactic digest references, exactly as in the existing
record contract. No byte origin, distinctness, semantics, actual
measurements or claimed association is inferred for either. Scalar
snapshot counts cannot establish a complete ledger or no paid replay;
raw log candidates cannot establish ingestion finality. The result
explicitly reports six candidate links only, both roles unresolved,
all acceptance/authority false. Existing retained readers, five-record
validator, epoch/controller and admission checks remain unchanged; no
new retained association, writer, capture or operation is wired.
Fictional regressions cover corrupt candidate/digest, role swap,
binding/time drift, unknown-role syntax, forged/held coordinator or
scope substitution and no additional adapter calls.

### Proposed independent preclaim ledger inventory receipt (design only)

The remaining `ledgerDigest` has a more precise prospective technical
source than the scalar preclaim counts: the existing recovery inventory
projection in `RemoteOperations.prepareRecovery` and its independent
`inventory` validation in `bookmark-recovery-contract.mjs`. It distinguishes
reservation totals, monthly policies, development cap, paid evidence rows
and permanent slots. The existing operational prepare command changes
pause, recovery control and lock before collecting its inventory; it
must **not** be invoked, reused as a preclaim read, or rerouted to obtain
this proposal. The later post-restore ledger/barrier contract and actual
no-paid-replay observation remain separate.

For a future separately qualified independent preclaim read-only producer,
propose three exact supplied private canonical snapshot records with closed
fields `schemaVersion:1`, `role:preclaim_ledger_snapshot`, `binding`,
`phase` (fixed before, after or final), `readbackCompletedAtMs`, and
`inventory`. The binding is the exact existing preclaim binding; each
reference identifies the corresponding genuine coordinator control readback
(and is not itself actual acquisition time). The inventory fields exactly
match the existing recovery inventory shape: `totals`, `policies`,
`developmentCap`, `evidence`, `slots`. Require all five independently
supplied components; do not generate empty arrays from the existing
zero counts. For this first-ever empty preclaim cohort, reservation totals,
paid evidence rows and permanent slots must be explicitly supplied empty,
the full ordered monthly policy rows must match the existing genuine
readback months, and development cap must match its exact control/phase
projection. All three inventories must agree; the existing source
still independently requires zero scans/jobs/reservations/evidence/slots
and empty markers. An actual producer must independently acquire complete
known row projections within each original readback bracket, not simply
assert matching receipt times or reconstruct history. No new query
implementation or route is proposed by this design.

Propose the complete canonical candidate role receipt fields
`schemaVersion:1`, `role:ledger`, `binding`, `beforeReceiptDigest`,
`afterReceiptDigest`, and `snapshots`. The supplied input is a fixed ordered before/after/final list of exactly
`{sha256,bytes}` wrappers. The output snapshots are exactly
`{sha256,snapshot}` wrappers of the parsed canonical supplied objects and
their individual full-byte SHA-256 digests. Each supplied record and the
outer receipt are bounded by the existing 8 MiB private record limit;
existing inventory bounds are 1,000 totals/policies, 5,000 evidence and
10,000 slots before requiring the first-ever preclaim empty arrays. Reject missing, swapped,
duplicated, altered, wrong-target/time, nonempty or policy/cap-mismatched
candidate inputs; the outer receipt digest is a distinct link to all three,
not a single row hash or a scalar count. The separate pure `verifyPreclaimLedgerReceiptCandidate` now compares
that digest to the existing quiescence candidate's `ledgerDigest` after
requiring the already reviewed six candidate links, without changing
the six-link checker's result or actual five-record/epoch/retained-reader
refusal behavior. Fictional tests cover exact row wrappers/digests, phase
order/time, complete explicit empty arrays, matching ordered policy/cap
rows, forged/held coordinator, corrupt/missing/extra inputs and no extra
adapter calls. The new result remains supplied-candidate only with actual
ledger origin, replay, ingestion and authority unevaluated/false.

A separate fixture in the existing readback suite now extracts and checks
the exact five read-only SELECT literals and bounded evidence parameter
from the published recovery preparation source, without invoking that
operational method. It executes those exact selectors against the real
migration schema in an invented in-memory SQLite database with
query-only enabled, and constructs the three independently supplied
fixture inventories from the selected rows, not the coordinator counts.
Zero-value reservation rows, preserved paid-evidence rows and permanent
slot rows are independently discovered and each make the pristine-cohort
candidate refuse. The fixture checks no SQL changes or recovery-control
change. This establishes the local selector/schema relationship only,
not native D1 consistency/completeness, actual row acquisition, the
future protected producer or recovery acceptance.

This is an explicit prospective design choice, not an existing retained
wire format, actual observation, comprehensive row acquisition, ledger
proof, owner review, physical queue state, uninterrupted quiet or
no-paid-replay qualification. The row producer, real native scope and
clock/receipt provenance would need separate qualification. The existing
two-raw-role association remains unchanged; actual ledger and ingestion
witness are still unresolved. No native adapter, operation, storage,
authority, capture, provider, recovery or gate change is introduced.

### Scope and open decisions

These are prospective byte-role proposals, not a newly approved producer,
wire format, storage operation, live controller or claim. Independent
source review should decide the proposed field order, exact scope and time
mapping (in particular grouping the final readback with the after role)
before an implementation. Do not reinterpret old unknown digest slots.
The isolated candidate projections above do only the in-process
preparation. Subsequent retained association must refuse
role swaps, missing final recheck, source/binding or time drift, altered
canonical bytes, quota missing/duplicate/changed additions, and proof/receipt
digest confusion.
A future retained association would need independent exact current custody,
private inventory and byte readback checks, not simply trust this proposal.

The actual forecast input's metered measurement/owner review and the
secure separate native-only/read-adapter integration remain unresolved;
those cannot be supplied by a source reviewer or a signed-in CLI alone.
Any actual producer or retained proof must be explicitly qualified within
the existing held scope. No new credential, access, storage, wait, query,
dispatch, provider, claim, workload, deployment or recovery is authorized
or implemented by this design. It establishes no actual timing,
historical presence, physical backlog/quiescence, owner review, headroom
or gate acceptance.

### Proposed independent positive ingestion witness receipt (design only)

The remaining `ingestionWitnessDigest` needs a positive observation, not
a reinterpretation of zero background events or the existing eleven
aggregate status reads. The protected status diagnostic validates a fixed
authenticated GET and exact compact paused status body, but does not
retain a per-request native correlation. Its existing context, request
count, output and permission boundaries must not change or be reused
as a preclaim capture path.

The official [Workers Logs invocation fields and Fetch request data](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#fetch-request-data)
describe native request headers, URL/method, response status, Worker,
version, handler, outcome and event/request identities. An independently
generated non-secret request correlation can therefore be a prospective
link to a positive invocation, if the exact deployed header representation
is separately qualified. Ray IDs alone are [not guaranteed unique](https://developers.cloudflare.com/fundamentals/reference/cloudflare-ray-id/);
do not use them, event IDs, trace IDs, nearest timestamps or status counts
as substitutes for that link. The [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/#query-telemetry-via-the-rest-api)
describes typical ingestion latency, not an authoritative finality
watermark. One positive match is not a bound on unseen events.

Propose two separately supplied, private, canonical records linked to the
genuine completed unclaimed coordinator's existing binding and quiet
tail references. For a future separately qualified request producer, use
one existing fixed authenticated
`GET https://staging.tallyman.niobium.co.nz/api/v1/status` without
redirect, query parameters or provider activity. Add only the proposed
`x-tallyman-observation-id` request header, an independently generated
fresh nonzero 128-bit random value encoded as 32 lowercase hexadecimal
characters. It is a non-secret correlation value, never a credential,
authorization or ownership assertion; keep it within private evidence. Do not implement or send that
request in this source package. The proposed closed request receipt
fields are `schemaVersion:1`, `role:preclaim_ingestion_request`,
`binding`, `method`, `url`, `correlationId`,
`requestStartedAtMs`, `requestCompletedAtMs`, `responseStatus`, and
`statusBody` (exact compact UTF-8 JSON string). Require the exact fixed
method/URL and request receipt `responseStatus === 200`, matching source
commit from the genuine control readback,
and the existing status producer's fixed schema version `'3'`
(`src/worker/api.ts`, three migrations at this exact base), not an
invented schema field on the readback. Use the existing closed paused
status shape/zero counts, canonical UTC checkedAt within the existing
five-minute response tolerance and null or canonical UTC lastDispatcherAt.
Require a supplied request duration at most ten seconds,
strictly positive, within the coordinator's quiet-tail reference ending
at the completed second readback. The supplied clocks are not actual
elapsed chronology. No request/response header collection, Access
identity/secret, credential or request body belongs in this receipt.

A distinct future native telemetry producer must retain the exact original
private invocation response with query context, rather than construct
an event from the request receipt. Propose closed supplied capture fields
`schemaVersion:1`, `role:preclaim_ingestion_native_capture`,
`binding`, `window`, `queryStartedAtMs`, `capturedAtMs`, and
`page`. The window is exactly `{workerName,allVersions,handler,eventType,
fromMs,toMs,headerName,correlationId}`, derived from the existing
coordinator target/quiet-tail bounds and the request receipt: all versions,
Fetch handler, native `cf-worker-event`, constant proposed correlation
header, exact proposed value. A future independently verified query must
not filter to a favorable version, status or outcome; its exact
authorized query selector, returned wire shape and native provenance
remain unqualified. Require a complete single page with exactly one
matching native invocation, exact declared matching-event count, no
ambiguous/truncated/error/continuation or non-unit sampling indication,
the existing strict response metadata checks and bounded source capture.
Query references must start at least two minutes after the observation
window (at most ten minutes), finish within three minutes, and not
exceed the exact final readback reference. Require exact matching current
Worker/version, Fetch invocation, documented native metadata request ID
and distinct event ID, successful outcome and exact native response
status 200 equal to the request receipt responseStatus, exact GET URL/method, and event timestamp within the supplied request
bracket. The timestamp is only a conservative candidate check, not
an authoritative invocation start/end clock. Native header shape for
the **fictional candidate** is `$workers.event.request.headers` as an
object with exactly one case-insensitive occurrence of the proposed
lowercase header name, holding the exact scalar value. Do not normalize
aliases, accept arrays/joined values, missing/replaced/redacted content,
duplicate member names, or infer identity from any other field. The
actual native representation and whether the header survives are
explicitly unverified; refuse unsupported actual shape rather than
adopt this fictional shape as established provenance. Other native
fields/headers remain in the separately protected raw evidence; no
unrelated data or header values are projected into the receipt.

Both input wrappers are exactly `{sha256,bytes}`. Independently check
bounded canonical JSON with fatal UTF-8, exact hash and no ambiguous
member representations; cap request record to 64 KiB including a
16 KiB compact status body and native record to the existing 8 MiB
private page limit. Require matching fixed binding and distinct input
digests. The proposed outer canonical candidate record fields are
`schemaVersion:1`, `role:ingestion_witness`, `binding`,
`beforeReceiptDigest`, `afterReceiptDigest`, `requestReceiptSha256`,
`nativeCaptureSha256`, `correlationSha256`, `nativeRequestIdSha256`
and `nativeEventIdSha256`, using exact independently supplied bytes
and hashes of the validated identities. It is a distinct candidate
digest for the existing quiescence record's ingestion slot, not a
physical or historical association. A separate pure reader may check
candidate consistency after the six existing links, with invented
fixtures, no default transport or actual proof. Reject mismatched
binding, correlation, version, time, wrong or mismatched request/native
response status (including matching non-200), other HTTP facts, noncanonical record,
wrong/duplicate/missing event, malformed or alternate header shape,
sampling/truncation/error indications, forged/held coordinator,
inconsistent digest and role substitution.

This design resolves a possible byte/link contract for **one positive
same-target ingestion candidate**, not the actual independent request
or native capture producer. It establishes neither continuous hold,
physical emptiness, complete native ingestion or currentness, account
log headroom through daily resets, actual evidence custody, owner review
nor gate/effect authority. Actual protected acquisition, verified
response provenance, clock bounds, raw private custody, independently
qualified producer/shape and authoritative finality or independently
accepted bounds still require separate evidence. No capture, new route,
network, storage, runtime change, permission, workload, release or
recovery is implemented or authorized here. All existing acceptance
and refusal conditions remain.

The separate pure `verifyPreclaimIngestionWitnessCandidate` now checks
those two proposed supplied-record shapes after the unchanged six-link
verifier. It verifies the existing strict event-view ingestion and page
metadata, including clean/unit-sampling indications on the recognized
native event, request, response and series aggregate subobjects (not
arbitrary request headers), exact status and native header correlation, input/role/link
hashes and fixed time bounds, while retaining only candidate digest
references and hashed identities. Its fictional regression includes
missing or alternate headers, duplicate/shadowed representation,
malformed/duplicate/extra native events, source/time/role mismatch,
non-200 or conflicting HTTP responses, truncation/sampling/errors,
forged/held coordinator, and no additional adapter calls. All actual
request/capture origin, header shape, currentness, finality, ledger,
quiescence, headroom and authority remain explicitly unevaluated/false.
No actual producer or network path is implemented.

### Proposed D1 point-in-time quota proof links (design only)

The existing partial inventory reader already independently rederives
three D1 point-in-time inventory candidates from exact supplied private
observation bytes, genuine retained custody and original exact public
source manifests. It does not bind those source bytes to the three
individual `proofSha256` fields in the supplied preclaim headroom
candidate. The existing forecast receipt derives a separate forecast
link and validates supplied amount/window/headroom shape, not the
underlying measurement. This proposal closes that distinct candidate
link gap without reimplementing the inventory or forecast validators.

The official [List D1 Databases](https://developers.cloudflare.com/api/d1/methods/list/)
documents the account-scoped listing and database byte-size field;
[pricing](https://developers.cloudflare.com/d1/platform/pricing/) and
[limits](https://developers.cloudflare.com/d1/platform/limits/) distinguish
total account storage from daily reads/writes. An eventual native producer
would need the exact independently authorized unfiltered account inventory
(page 1, existing bound 50, explicit UUID/name/size fields), independently
retained original bytes and current source/target association. The
current strict one-page reader deliberately refuses other shapes,
unknown pagination or missing/ambiguous data; documentation does not
qualify deployed actual wire shape, scope, freshness or coverage. No
native request, list route, credential, fallback or producer is added here.

A separate source-only candidate reader may accept the genuine completed
unclaimed coordinator, genuine retained custody, explicit original local
public source root and exact canonical supplied observation, forecast and
headroom bytes/digests with explicit reference time. Require independently
verified custody's fixed target, target digest, exact source including
release byte and record digest, and custody result receipt to equal the
coordinator's existing before/after binding. Reuse
`derivePreclaimForecastReceiptCandidate` with the exact forecast and
headroom inputs and `derivePartialFreeHeadroom` with those exact forecast
bytes and the observation, original-source root, custody and explicit
reference. Do not trust a supplied projection, change either validator,
or introduce another source-root reader. The existing no-fetch local
Git/source manifest validation remains in force. Only invented local
source checkouts and supplied fixture bytes are proposed for testing.

Use the existing observation shape
`{schemaVersion,source,accountId,targetDigest,sourceCommit,d1,access}`,
with exact `source:cloudflare_inventory_candidate`, non-null D1 and
explicit null Access for this narrow D1 package. This refuses accidental
seat projection and does not change the existing partial helper's
Access behavior. Its D1 input remains the existing
`{observedAt,envelope}` with 1 MiB whole observation bound, exact
single complete first-page envelope and independently validated owned
staging/production manifest identities. Do not infer missing/negative
sizes or zero from absence. Require rederived disposition partial_only,
activationReady false, knownQuotaCount zero, exact same observation and
forecast digests, target/source, full 12 quota vocabulary. All eight
daily roles and Access remain unknown; exactly three D1 expected
candidates must be available (not insufficient). Require nonnegative
safe integer used and positive safe integer forecast, exact matched
row amount/plan/scope and time, no zero/negative remaining capacity.
Each corresponding supplied headroom row must already have the existing
`native_d1_inventory` source declaration and point measurement
`windowStart === windowEnd === observedAt`, equal to the independent
inventory observation time. The shared forecast validator continues
to require full supplied schema shape; those caller-declared measured
and complete labels are **not** actual qualification and are not
generated from this partial result.

For each of three fixed roles `account_d1_databases`,
`account_d1_bytes`, `database_bytes`, independently derive exact
canonical candidate bytes using the fixed field order
`{schemaVersion:1,role:preclaim_d1_inventory_quota,binding,quotaId,scope,
source:point_in_time_inventory_candidate,observationSha256,forecastSha256,
forecastReceiptDigest,observedAt,windowStart,windowEnd,used,plannedAdditional}`.
Each receipt is at most 64 KiB; link its own digest to only the
corresponding supplied headroom row proofSha256. The exact distinct
role-specific bytes avoid conflating one common source input with three
different quota facts. Do not include the containing headroom digest
inside the receipt (circular reference), or raw inventory rows,
resource/user IDs outside the existing binding, private header/body,
other account information. Require distinct receipt hashes and refuse
a selected digest copied into any other quota proof slot or conflated
with existing observation/forecast/forecast-receipt digests. This
does not assign semantics to any unknown role. Return only three
candidate links, private fresh receipt copies/digests and explicit
remaining nine unqualified quota roles; actual native read/provenance,
coverage, measurement, owner review, headroom, quiescence and effect
authority remain unevaluated/false.

Fictional test obligations: genuine vs forged/held coordinator or
custody, exact original local source and owned manifests, independent
observation/forecast/hash and bound changes, noncanonical/extra
scope, missing/null D1 or non-null Access, malformed/foreign/ambiguous
or clipped inventory and missing file size, insufficient capacity,
wrong role/scope/source/value/plan/time/window, cross-quota digest
substitution and receipt corruption, input digest reuse, no fallback
from unknown quota. Assert all unqualified roles remain unknown and
no new network, store or actual association. No change to actual
retained five-record reader, forecast, partial inventory, admission
or gate validation is needed. A future independently qualified native
producer and measured account storage/total completeness remain
separate obligations; the existing actual hold, daily counters,
Access aggregate, positive finality and actual owner evidence are
unresolved. No real source acquisition, route/operation, capture,
deployment, recovery, collection or costs follow this design.

The isolated `verifyPreclaimD1QuotaReceiptCandidates` now implements the
three supplied candidate links using both unchanged existing validators,
the exact independent custody and completed coordinator binding, and
defensive bounded input copies before the existing no-fetch original
source check. It requires the three point-time values, plan and source
declarations to agree and their role-specific hashes to occupy only
their corresponding slots. Its invented regression uses the actual
existing local source manifest verification and supplied fictional
inventory, rejects corrupted source, incompatible custody/role/window,
missing/foreign/ambiguous/clipped inventory and digest substitution. A
contradictory singular error or explicit non-true success on any supplied
native D1 row refuses before
the existing partial reader; unrelated documented row fields are unchanged.
The fixture confirms no additional native adapter calls. The other nine quota
roles remain unqualified, all gate-known counts zero.

A separate future daily-source research lead (not used by this reader):
the official beta [D1 Insights database usage endpoint](https://developers.cloudflare.com/api/d1/insights/methods/databases/)
describes per-database read/write totals from the billing/analytics data,
including batches and deleted databases with usage, and an explicit
resolved UTC query interval. It returns only a bounded, nonpaginated
top list and usage has delayed availability. Returned row count is not
an independent complete-account counter or finality watermark; absence
does not establish zero. Actual current availability, full account
coverage, cutoff/finality and proof qualification remain unknown. No
request, new native producer or daily quota link is implemented.

### Proposed reusable daily D1 reported-value projection (design only)

The D1 Insights usage source above is **already implemented** by
`captureD1Usage` in [usage-capture.mjs](../ops/usage-capture.mjs)
and described in [operations documentation](../ops/README.md).
It sends one bounded account query for UTC midnight inclusive to request
second exclusive, sorted by rows read, limit 100. The existing response
checks require nonempty below-cap rows, exact resolved UTC interval and
returned count, descending read order, valid distinct database UUIDs,
safe nonnegative counters, and exact selected/peer names whenever their
IDs are present. It includes all returned database usage, including
deleted databases, not merely the current inventory. Missing selected
database is unknown. Its four metrics are explicitly measured **partial**:
late completed batches are not bounded by the query response. The
capture currently discards the raw page after deriving aggregates.
No new endpoint or replacement daily usage semantics is needed.

For future independent raw receipt verification, propose extraction of
the existing response-to-reported-value logic into one reusable pure
`projectReportedD1DailyUsage` source function, leaving the current
operational capture as its only normal caller. The function accepts a
supplied native envelope, the existing selected and peer database
identity coordinates, and exact requested UTC start/end seconds. It
returns only a closed categorical reported-values result: the four
fixed local/account read/write values (safe nonnegative integers or
null), with no raw names, identifiers, query transport, clock, retries
or authority. The existing malformed/below-cap/identity/overflow and
absent-owner behavior must be preserved exactly. The existing
`captureD1Usage` still owns the query, clocks, errors and
`known(...,'measured','partial',...)` / unknown aggregation; only its
response projection is factored. No change to the endpoint, query
parameters/order, authorization, runtime metrics, threshold handling,
other usage modes or actual gate. Do not apply this function to
actual external input here, or add a new native reader.

Separately supplied future raw-receipt qualification needs the original
independent custody/source identity, complete exact request window,
response bytes and digest, and the existing trusted original source
manifest/peer identity validation before accepting its projected
partial report. A future private receipt can bind the exact supplied
source/time and four partial reported values using the same pure
projection, not another parser or a re-run of capture. That receipt
still cannot fill the four measured-complete daily headroom
`proofSha256` roles without separately supported authoritative
current-day coverage/cutoff evidence. Matching amounts, a short list,
no errors or delayed typical ingestion do not establish current
complete amount or a safe upper bound. No assumed zero, estimated
substitute, new permission, actual custody or authoritative producer
is established. The private role and exact original-source reuse
need separate review before a receipt implementation.

Test obligations for this limited source extraction: preserve existing
invented capture tests and result/quality/coverage/reason behavior; add
direct pure fixture tests for exact inclusive/exclusive UTC bounds,
below-cap rules, malformed/duplicate UUID/identity/window, missing owned
row, deleted/unrelated row inclusion, safe aggregation and overflow.
Prove the extracted result does not establish measured-complete usage
and no default network, clock, output/store, native producer or gate
path is added. The future independent raw receipt must additionally
reject ambiguous original wire bytes and contradictory recognized
envelope/row flags; those are review obligations for the future
receipt, not a change to the existing operational usage behavior in
this extraction. No live capture, acquisition, actual role association,
admission, provider spend, release or recovery is authorized or invoked.

The source extraction now lives in
[`d1-daily-usage-projection.mjs`](../ops/d1-daily-usage-projection.mjs).
It returns `{disposition:reported_partial_values,values}` where values
contain only the four fixed reported counts or null. The supplied seam
additionally refuses non-JSON sparse/extra array coordinates and
non-UTC-midnight/empty window inputs without contacting a service.
The original capture caller keeps the same fixed limit, request and
clock ordering, permission/error categories, observed time, measured
partial coverage and unknown handling. Direct fictional tests compare
the four projections with existing capture metrics, below-cap bounds,
exact windows, casefold duplicate IDs, missing owner, explicit zero,
deleted DB inclusion and independent overflow; the caller clock
regression verifies the original response/observation ordering and
unchanged seven GET fixture calls. This does not retain a raw native
receipt, fill a daily proof slot, qualify full usage or authorize work.

### Proposed shared original D1 identity projection (design only)

The future independent daily raw report cannot safely use a
caller-supplied peer database name or ID. The retained custody brand
has the selected staging target and source, but not the validated peer
database coordinates. The existing private `manifests` function in
[partial-free-headroom.mjs](partial-free-headroom.mjs) already verifies
those coordinates against the original exact local source. Re-running
a native inventory or duplicating the Git/manifest validation would
not be a substitute for that independent source check.

Propose factoring that exact existing no-fetch source validation into
a single shared `readOriginalD1IdentityProjection({custody,sourceRoot})`
source function, with an explicit genuine retained-custody brand check.
Keep the original byte/identity rules and existing categorical failure
codes. No caller-supplied manifest document, alternate path, Git
revision, selector, command, credential or default root is accepted.
The only local reads are the same existing fixed original source
`infra/environments/staging.json` and `production.json` files: explicit
root resolved exactly as before (relative or absolute input accepted,
resolved path must equal realpath), HEAD exactly the custody source
commit, regular nonsymlink files with the existing 64 KiB bound and
exact realpath, exact bytes equal to the original commit's Git blobs.
Keep the existing isolated child Git environment, no protocol/lazy
fetch/prompt/global config, 15-second command and 256 KiB response
bounds, same two commands and private parse errors; no new source
acquisition or operation.

Both original manifests still pass the same mutual
`validateManifest` checks. Both owned Workers and exact distinct
canonical D1 UUIDs remain required; the selected staging D1 ID, Queue
ID, Worker name and ownership marker must match the genuine custody
target. Only the needed verified database coordinates are projected:
`{disposition:original_d1_identity_projection_only,targetDigest,
sourceCommit,stagingDatabase:{id,name},peerDatabase:{id,name}}`. The
projection is private, narrow, and immutable; do not return full
manifest documents, source path, Git command results, unrelated
resource identifiers, configuration or credentials. It has no actual
account/native/currentness/coverage, truth, custody-issuer or effect
authority. A future report consumer must independently invoke this
existing checked source function for the genuine matching
coordinator/custody; it cannot accept a caller-supplied projection as
an authoritative identity.

The current partial headroom caller alone is updated to consume only
these two fixed database coordinates from this same verifier. Its
D1 row matching and all inventory/forecast, partial/unknown,
point-time semantics, receipt links and acceptance outputs remain
unchanged. No new operational caller, route, workflow, data read or
actual evidence acquisition. The later supplied daily raw receipt
must separately review exact binding, canonical native bytes,
window/source/coverage and privacy before using this reusable local
identity result. No measured-complete quota proof slot can be filled
from this projection or the reported partial value.

Fictional source verification obligations: exact retained custody,
matching committed source blobs and original selected/peer identities,
narrow deterministic immutable result and no raw configuration; reject
forged custody, changed/null/missing/symlink or oversized manifest,
wrong source HEAD and target identity drift, preserving existing
partial reader's categorical refusals. Reuse existing fixture source
root and exact local Git reads only, no actual account, live source,
new access, native operation, release or gate qualification.

The shared source check now lives in
[`original-d1-identity-projection.mjs`](original-d1-identity-projection.mjs),
with the same fixed reads and Git invocation bounds, exact source and
mutual manifest checks, explicit retained-custody brand and frozen
narrow identity coordinates. The existing partial reader consumes
only those coordinates; no new consumer or actual read path is activated.
Explicit existing refusal categories are preserved; formerly raw local
filesystem exceptions now use the existing categorical source-unverified
error rather than expose local paths. Fictional source tests cover
relative/absolute resolved roots, immutable exact output, forged
custody/extra selector, wrong HEAD, missing/altered/oversized/symlink
manifest and mismatched canonical target; existing partial output
and held candidate tests remain in force. This is a local source
verification primitive, not actual native evidence or admission.

### Proposed supplied daily D1 partial report receipt (design only)

The reviewed reusable `projectReportedD1DailyUsage` and original-source
`readOriginalD1IdentityProjection` now resolve the two missing local
source prerequisites for an independently supplied partial report. The
[documented beta response](https://developers.cloudflare.com/api/d1/insights/methods/databases/)
has the success/errors/messages/result/result_info envelope, the five
row fields used by the current projection, and count/order/query_window
metadata. The vendor describes a descending, bounded top-list without
pagination, including deleted databases with usage and delayed completed
batches. The existing operational `captureD1Usage` sends limit 100 and
retains only derived metrics, not raw transport bytes. Therefore a future
independent receipt must rederive partial amounts from separately
supplied source-bound response content, never accept the saved scalars
or call the operational capture again.

Propose one private source-only `verifyPreclaimD1DailyReportCandidate`
with explicit genuine completed unclaimed coordinator, genuine verified
retained custody, sourceRoot, referenceMs, requestReceipt and
reportResponse. Each latter input is exactly `{bytes,sha256}`, with
positive bounded Buffer copied before any asynchronous source checks;
request is at most 64 KiB and response at most 1 MiB. Each uses the
existing pretty JSON plus LF exact canonical serialization, strict UTF-8,
and independent SHA-256. The two digests must differ, and malformed,
noncanonical, duplicate/shadowed-member or substituted input refuses.
These are proposed canonical supplied receipt representations, *not*
proof of the original HTTP wire bytes, independent producer or custody.
No supplied path, credential, client, request/response headers, raw
transport or new native interface. Actual native envelope normalization
and independently trusted producer/capture remain open.

The completed coordinator and custody must agree on the same full
before/after binding (exact target, targetDigest, source/release/record
and resultReceipt as in the existing D1 point-time candidate). The
closed request receipt contains exactly `schemaVersion:1`,
`role:preclaim_d1_daily_report_request`, `binding`, `method:GET`,
`path`, `query`, `requestedAt`, `observedAt`, `responseStatus:200`, and
`reportSha256` referring to the exact independently supplied response.
`path` must equal the fixed existing account endpoint
`/accounts/{binding.target.accountId}/d1/insights/databases`. `query`
contains exactly the existing `since`, `until`, `order_by:rows_read`,
`limit:100`; no selected database filter, alternate account, query or
pagination. `requestedAt` and `observedAt` are positive safe integer
UTC seconds, and `requestedAt` is the exclusive request end; `since`
is the UTC midnight of that second, strictly before `until`. Both
query strings match the exact current caller ISO serialization. Require
`observedAt >= requestedAt`, both within the UTC day and one-hour
freshness of the explicit referenceMs, and the existing coordinator
completion/freshness checks (reference at or after capturedAt, before
read at most one hour old). These are supplied-clock consistency only,
not actual time/provenance. No assumption of continuous quiet or
currentness, including across midnight, ordinary delayed ingestion or
stale native response. The actual HTTP 200 origin is not established.

For this limited *prospective receipt* accept only the documented
success shape, not a new general Cloudflare parser: exact five envelope
fields, `success:true`, empty errors and messages, exact three
result_info fields and its exact two query_window fields. Every row has
exactly the five documented fields used by the existing projection
(database_id, database_name, queries, rows_read, rows_written). Reject
unknown or contradictory metadata fields, including error, pagination,
sampling, truncation or continuation, rather than interpreting an
undocumented wire variant. The existing pure projection still owns
nonempty/below-limit, count, order, UUID, counter, name, duplicate,
missing selected-row and safe aggregation semantics. Independently
check that both resolved window strings are exactly the expected UTC
seconds (canonical ISO, or the same UTC spelling with fractional zeros
shortened/omitted) to avoid date rollover/zone ambiguity. If a row's
casefolded ID matches the verified selected or peer database, require
its exact verified ID and name, never count an alias as another DB.
Keep all other valid rows in account projection, including deleted
DBs. No omitted owned row becomes zero. Require at least one
non-null projected amount; reject structurally invalid or entirely
unusable report rather than generate a receipt claiming a valid report.
Per-field missing/overflow remains null, explicit reported zero remains
zero. This stricter supplied shape does not change the existing actual
capture caller or other partial helpers.

Derive one bounded canonical private `preclaim_d1_daily_partial_report`
receipt from exact binding and before/after receipt digests, independent
request and response SHA-256, exact requested/observed window seconds,
and the four fixed rederived reported values only. The receipt digest
must be distinct from the input and coordinator digests. No raw
response, names, IDs outside existing binding, path or caller strings
propagate to output. Return proposed receipt bytes/digest and partial
values with disposition `d1_daily_partial_report_candidate_only`.
All actual origin/currentness/coverage/role-association and measurement
remain not evaluated, knownQuotaCount zero, ownerReviewVerified,
headroomQualified, quiescenceVerified, activationReady and
effectAuthority false. In particular do not map this digest into any
of the four daily measured-complete quota proofSha256 slots, add a
new slot, modify a retained five-record reader, validate actual headroom,
or infer a complete account amount or safe upper bound. An independent
actual producer and authoritative completeness/cutoff evidence are still
required before the corresponding daily quota proofs. Other quota roles
and Access remain unchanged. No capture, operational caller, storage,
network query, waiting, credential, release or recovery is introduced.

Fictional qualification obligations: exact fully bound coordinator and
retained source verification with original stage/peer IDs/names;
independent canonical receipt and report hashes, fixed unfiltered
request/limit/interval, supplied clock and reference consistency,
nonempty below-limit results, exact reported values/zero and missing
selected/overflow behavior, deleted database inclusion. Refuse
rehashed wrong source/target/account/path/window/day/time/role,
wrong HTTP status, filtered query, duplicate identity, alias,
recomputed contradictory envelope/result_info/window/row fields,
ambiguous raw serialization and forged/held custody/coordinator. Confirm
no source reads beyond the fixed reviewed manifest verifier, no adapter
or capture call, no raw identities outside existing binding or retained
role/actual proof/authority asserted. Preserve existing operational and
partial-reader regressions. Review this exact design before code; no
actual bytes or measurement are represented by these fictional tests.

The supplied implementation is
[`preclaim-d1-daily-report-candidate.mjs`](preclaim-d1-daily-report-candidate.mjs).
Both bounded independent byte roles are snapshotted; canonical exact
JSON, closed documented native success shape and supplied UTC seconds
and reference consistency are checked before the existing no-fetch
source verifier and pure partial projection. Output binds the exact
request/report digests, genuine matching coordinator/custody and four
fixed partial values, with at least one independently reported value
present, no raw response or additional identifiers and no complete
proof-slot linkage. Fictional regression covers rehashed contradictory
metadata, casefolded identity/duplicate, window/ref substitution,
absent owned and explicit zero/overflow behavior, raw ambiguity and
caller byte mutation without further adapter calls. No actual wire
provenance, coverage, finality, quota or effect is established.

### Proposed Zero Trust Overview aggregate quota link (design only)

The ninth non-D1-inventory quota role `account_access_seats` is distinct
from the eight daily roles. The present partial inventory helper's
redacted per-user `access_seat` flags are not the actual aggregate
of all billable Zero Trust seats; the D1 point-time candidate explicitly
requires null Access. Do not change either existing reader or infer
aggregate usage from the number of users, service tokens or sessions.
The existing preclaim headroom contract explicitly distinguishes
`zero_trust_overview_aggregate` from native D1 inventory and daily
meter sources, but has no independent source receipt link for it.

The official [Cloudflare One Analytics overview](https://developers.cloudflare.com/cloudflare-one/insights/analytics-overview/)
describes an organization-level Global status report of **Total seats,
Used seats and Unused seats**. [Seat management](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)
identifies Overview as the place to see consumed and remaining seats;
its separate user management interface is not required for this fact.
This supports a distinct aggregate candidate input, not a newly
invented native API or proven Dashboard wire schema. The source does
not establish that a particular signed-in account, exact Free plan,
current timestamp, captured copy or independently trusted producer is
available. No actual dashboard read, user inventory, contact/support,
credential change or browser automation is proposed.

Propose an isolated `verifyPreclaimAccessAggregateReceiptCandidate`
with the genuine completed unclaimed coordinator, genuine verified
retained custody, exact independently supplied overview/forecast/headroom
bytes/digests, and explicit referenceMs. Match the complete genuine
before/after binding to custody (target, targetDigest, source including
release and record hashes, and custodyResultReceipt) exactly as the D1
point-time candidate. Each of the three inputs is a positive Buffer at
most 64 KiB with independently pinned SHA-256, exact strict UTF-8
pretty JSON plus LF and no duplicate/shadowed or extra fields. Copy
supplied bytes before validation. The proposed aggregate observation
is exactly `{schemaVersion:1,role:preclaim_access_overview_aggregate,
binding,source:cloudflare_one_overview_global_status,accountId,
observedAt,totalSeats,usedSeats,unusedSeats}`. This is a future
canonical **supplied** representation, not captured Dashboard markup or
transport. Require accountId equal to the exact existing target account,
full binding equality, positive safe integer observedAt (milliseconds),
nonnegative safe integer counts with no signed zero, totalSeats equal
to the exact existing `QUOTAS.account_access_seats.limit` (50), and
safe `usedSeats + unusedSeats === totalSeats`. The exact required limit
is a candidate policy match, not a proof of actual plan. No plan label,
text scraping, account selection, hash of personal identifiers, list
or alternate source field is accepted. Explicit zeros may be reported;
missing, partial or contradictory values are never zero or inferred.

Reuse `derivePreclaimForecastReceiptCandidate` unchanged with the exact
supplied forecast/headroom inputs and reference. Require its recognized
candidate-only disposition, all actual authority false, exact input
hashes and forecast receipt hash; headroom's full binding equals the
genuine coordinator binding. Use only the single existing
`account_access_seats` row: exact account scope, supplied source
`zero_trust_overview_aggregate`, measured/complete declaration (not
actual qualification), `used` equals overview usedSeats, exact
point-time `windowStart===windowEnd===observedAt` equal to the
independent aggregate observation. The shared validator still checks
full vocabulary, forecast positive, fresh supplied window/capture and
strict positive remaining capacity. Independently require safe
`usedSeats + plannedAdditional`, exact positive plan and
`unusedSeats - plannedAdditional > 0` under the existing fixed limit.
No different quota or daily source qualifies by this candidate. The
source receipt holds the explicitly reported aggregate, not the user's
actual Free plan or authority. No new sourceRoot, network, clock or
native producer is involved; only the existing genuine custody and
coordinator bind the proposed account-level aggregate.

Derive exactly one private bounded canonical receipt in this field order:
`{schemaVersion:1,role:preclaim_access_aggregate_quota,binding,
quotaId:account_access_seats,scope:account,
source:overview_aggregate_candidate,overviewSha256,forecastSha256,
forecastReceiptDigest,observedAt,windowStart,windowEnd,totalSeats,
usedSeats,unusedSeats,plannedAdditional}`. Link the digest only to
that exact headroom row's `proofSha256` (not the containing headroom
hash, which would be circular). Require independently distinct input,
forecast receipt, forecast proof and new role digests; refuse reuse in
other quota rows, including the D1 or daily roles. Never generate a
measured assertion, alter headroom, read private original data, fill
another proof field or associate a stored actual slot. Return only
this candidate receipt bytes/digest and matched role, the other eleven
roles explicitly unqualified by this independent input, exact input
digests, zero gate-known and actual origin/coverage/measurement/currentness/
role-association not evaluated, ownerReviewVerified, headroomQualified,
quiescenceVerified, activationReady and effectAuthority false.
Source-qualified D1 or daily partial inputs are independent, not
implicitly combined or elevated here.

Fictional review/test obligations: exact genuine versus forged/held
coordinator or custody, foreign binding/source/account, canonical
hash and size/shape/refusal, noninteger/negative/missing or contradictory
seat totals (including an over-cap or incorrect total), explicit
zero used with reported remaining, safe positive forecast under exact
point window and all existing forecast validator controls. Recompute
both input and candidate hashes for source/value/time/role mismatches,
refuse role digest reuse in unrelated quota rows or source/proof digest
alias, unknown/personal/user-list content, and demonstrate no additional
adapter, native query or actual acquisition. This closes an isolated
candidate source link only. Real independent aggregate observation and
producer/source-account-currentness/coverage qualification, actual
owner review and every held gate remain separate. No acquisition,
activation, release, support, exposure or permission changes follow.

The isolated source implementation is
[`preclaim-access-aggregate-receipt-candidate.mjs`](preclaim-access-aggregate-receipt-candidate.mjs).
It verifies only the three explicit independently supplied aggregate
counts, fixed policy limit, exact full genuine coordinator and custody
binding, existing forecast/headroom validation and one unique
point-time Access digest link. Every other role remains unqualified by
this input. Fictional rehashed negative controls include mismatched
source/account/value point/plan/aggregate, malformed canonical input,
personal or extra fields and copied role digests. No Users list,
Dashboard or source filesystem acquisition, actual plan/aggregate
coverage, measured qualification or effect authority is introduced.

### Risk-managed capacity version 2 (owner decision 2 January 2027)

The [revised capacity criterion](../../docs/design/free-capacity-acceptance.md)
keeps all actual proof and authority boundaries but no longer requires a
complete measured current-day daily quota map. Version 2 retained headroom
and its exact forecast candidate carry `capacityPolicy: risk_managed_free`;
all twelve positive plans are still required, known rows retain exact source
hashes and explicit unknown rows have an explicit reason and null proof,
usage and times.
The other four records retain their original exact version and linkage. The
two established raw-role associations are unchanged; v2 reports other roles
as `unresolved_risk_managed`, not an asserted fixed count of known quota
proofs. All old v1 candidate and historical interpretations remain separate.
No actual acquisition/owner review, native effect or gate is established.
