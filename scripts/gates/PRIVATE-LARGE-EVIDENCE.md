# Private large evidence transport: isolated draft proof

This source-only second transport is **not** wired into any deployed gate.
It does not add a provider call, infrastructure mutation, fixture run,
backup, paid service, or an alternate deployment path. The separate manual
**Private large evidence storage proof** workflow is not a Release step,
schedule, or pull-request job. It may only run after the owner confirms the
existing protected evidence-repository token was configured, the actual
small-file Contents proof passes, and the exact reviewed head is authorized.
The operator privately verifies the exact successful first-attempt small
proof run, actual creation commit and retained fictional bytes, then
supplies the single protected staging metadata secret
`TALLYMAN_GATE_EVIDENCE_PROOF_PIN` (not another credential). Do not put this
pin in a public variable, workflow input, log or artifact. The fixed
JSON object is at most 4 KiB, with exactly these keys:

- `schemaVersion:1`, `repositoryId` and `ownerId` positive numeric IDs;
- `runId` canonical positive decimal string, `runAttempt:1`,
  `headSha` exact 40-hex public proof source commit;
- `creationCommit` exact 40-hex private commit creating only
  `gate-evidence/v1/proof-<runId>/fictional-storage-proof.json`;
- `blobSha` fixed `6d7e17e121837643c4cfa9073dbe7c5cf2881e3c`,
  `sha256` fixed `d0122ba06bbac876086812e3c99e5ba8272750111944fecf1d9f6bcdfa81334f`,
  `size:60`.

To issue the pin after verified native success, independently inspect
only the exact derived private path on main using its path-filtered
commit history; require one creation commit, one added expected file,
one parent where that file was absent, and exact bytes at the creation
commit and main. No history scan for unrelated private evidence, no
new token, no recreation of a missing path. Keep actual IDs and commit
receipt private.

The workflow verifies the **exact pinned run**, not the latest run. It
checks the canonical active workflow ID/path, first-attempt manual
main run and named job/step with completed/success in the last 14 days
via the public source repo's ordinary read-only Actions token. It binds
the workflow, proof entrypoint and fixed dependencies to reviewed Git
blob identities at the run's exact head; storage/protection modules
must match the approved #26/#27 baseline or exact currently verified
main versions. See [workflow jobs REST API](https://docs.github.com/en/rest/actions/workflow-jobs).
Then the existing Contents adapter independently reads the exact pinned
proof at the creation commit and current main, pins private repo/owner
numeric IDs, verifies the fixed expected bytes/hash/size, and checks
current source main again. Those exact IDs are independently reused
for the large asset create/readback. Native metadata alone never proves
retained bytes; a successful prior storage step cannot prove current
token scope or broader durability. Missing/malformed/expired/drift or
denied reads stop without writes, selecting another proof, or retry.

The tiny proof first establishes the protected storage channel; this second
one checks the large binary path without actual evidence. It only writes a
deterministic 1,048,593-byte fictional pattern (larger than the 512 KiB
Contents cap), to a dedicated draft release. The exact bytes are generated
from the fixed source (byte at index i is i modulo 251); SHA-256 is computed
locally against the pinned
`f4bf9b8dec6e3e28b2ec33266145d244fe97a6bce1ec054ace053bab67d2ef9a`
and required against the API digest and two independent complete raw
readbacks. It creates an exclusive local 0600 source and restored file in a
private temporary directory. Public output is only categorical
`private_large_storage_proof` and `validation_gate:not_evaluated`. It is
not qualifying any real telemetry, restore, CPU, quota or durability gate.

## Fixed API and authorization boundary

Use the same exact only-repository, 14-day maximum fine-grained Contents
read/write + Metadata read token and protected staging secret described in
[small evidence proof](PRIVATE-EVIDENCE.md). No broader token, Actions access
to the private repository, admin permission, private repo workflow, billing,
Cloudflare, Access or provider credential. The automatically issued public
source repo workflow token remains Contents read and job Actions read for
main/environment/small-proof verification. Never log a token, a signed
redirect URL, raw response, repo/release/asset ID or private receipt.

Official sources:

- [GitHub Releases REST API](https://docs.github.com/en/rest/releases/releases):
  release create/read/list and draft state, fine-grained Contents write/read.
- [GitHub Release Assets REST API](https://docs.github.com/en/rest/releases/assets):
  binary upload to `uploads.github.com`, exact metadata including digest,
  duplicate name errors and possible incomplete starter after upstream failure;
  binary read can return 200 or a single 302.
- [GitHub-hosted runner network reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners):
  explicitly lists `release-assets.githubusercontent.com` for release downloads.
- [Release limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases):
  individual assets under 2 GiB; this is not permission to use that maximum.
- [Events triggering workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release):
  draft release creation is not equivalent to a published release event.
  In addition, this implementation checks the private default branch's complete
  bounded Git tree for absence of workflow files before either write and
  never publishes the draft.

Every private API operation rechecks the exact `niobium-nz/tallyman.evidence`
repository, User owner, stable numeric repo/owner identity, private not
internal, main, nonfork/nonarchived/nondisabled. The trusted caller must
independently establish the owner-only audience, no external integrations
or workflows copying evidence, and keep it private throughout retention;
the checks cannot prevent an administrator changing state concurrently.
The fictional workflow supplies the independent numeric repo and owner
ID pair from the verified small-proof pin; a trusted future caller must
likewise pin its exact approved identity. Both IDs must be present and
positive. Once configured or observed, that identity cannot be replaced by any conflicting receipt, even
if a same-name private repository has been recreated. An independent
restore pins the original receipt's numeric identity. The isolated
workflow's exact small-proof readback verifies only the pinned harmless
file, not a cross-run receipt chain for actual gate evidence.
The adapter verifies current private main and its exact tree, refuses
truncated or ambiguous trees and workflow paths before writes. It pins a
draft release to the exact selected private-main commit and a fixed tag
derived only from a proof run or a reviewed cohort identity. It never
creates a published release or edits/deletes an existing release, tag or
asset. GitHub immutable published releases cannot be appended; this
adapter's "immutable" is create-once application behavior with pinned
release identity and exact byte receipts, **not** administrator-proof
immutability.

The adapter checks complete bounded release/asset inventory (refuses page
links or a full page) and refuses preexisting tag, release, asset, starter,
or ambiguity. Initial draft is created once, with exact tag/name/body,
target commit, author and draft/unpublished/nonprerelease state;
independently read back by ID and exact tag inventory, initially empty.
It requires the exact documented literal upload endpoint derived from the
verified release ID rather than using an arbitrary returned URL. Asset
metadata must match exact name, upload state, content type, uploader,
size, SHA-256 digest and canonical asset API URL. Metadata is checked via
both the release's exact asset inventory and the individual asset API
before and after raw readback. No retries: a timeout, conflict, invalid
response, missing data, or unexpected state stops; the same adapter consumes
its write attempt before the POST. A failed write may have
taken effect; do not repeat/create a replacement, delete a starter, or
treat it as successful. Inspect the existing exact release/name/ID under
independent review.

Binary download starts only at the canonical authenticated asset API with
`Accept: application/octet-stream`. A direct 200 is supported. For 302
exactly once, the Location must be absolute HTTPS at the exact official
`release-assets.githubusercontent.com` origin, without custom port,
userinfo, fragment or malformed characters. The separate GET sends no
Authorization, Cookie, API headers or Referer, uses credentials omit and
redirect error, and never follows another redirect. Other hosts,
status codes, redirects, content types, content encodings, length
mismatches or body/hash failures stop; no guessed hosts or fallback.
Signed URLs are transient secrets and not returned or persisted. Raw
streams have an exact expected size and timeout; content-length when
present must agree, and streamed byte count and SHA-256 must match even
if it is omitted. Metadata responses are bounded to 1 MiB. A proof
or actual download denied by GitHub stays failed/unverified until the
documented channel is independently qualified.

## Planned large evidence size and future cross-run receipt

Per-object limits: exact original sealed archive bytes <=100 MiB,
exact telemetry or diagnostic proof bytes <=32 MiB, bounded non-telemetry
private record bytes <=8 MiB, isolated fictional proof <=2 MiB. No compression/reseal/reconstruction of original release
bytes, no truncation or fabricated CPU/usage evidence, no unbounded Git
history sharding. The application runner must still validate the original
sealed archive manifest, file count, per-file size, and archive/path
safety before restore; a raw transport checksum is not artifact acceptance.
The original gate's telemetry capture/diagnostic bounds, timing and hash
checks remain unchanged. A cohort release admits only the fixed `sealed-release.bin`, exact
digest-addressed `telemetry-<sha256>.bin`, and explicit non-telemetry
`evidence-record-<sha256>.bin` names. The record kind retains exact original
bytes with its own 8 MiB cap, never labels an operational receipt as
telemetry, and cannot be used in the isolated fictional proof namespace.
No phase runner invokes it in this source-only extension. Actual byte totals, available private
storage, minimum token lifetime, API limits, exact archive format and
all private evidence inventory remain to qualify before executing the
multi-day gate.

Before any actual gate phase, a separate reviewed cross-run protocol must
commit its bounded private receipt chain via the existing Contents adapter
on exact immutable phase/cohort paths. The manifest should pin numeric
private repo/owner identity, original public release run/attempt/source/
artifact digests, private draft release ID/tag/targetCommit, asset ID/name/
size/SHA-256 and exact predecessor/phase intent/result hashes. Persist
manifest after the asset's independent verified readback; a crash before
manifest completion leaves ambiguous existence, not permission to retry.
Later restore must read the exact pinned private receipt at its recorded
commit and current main, revalidate the original source/release binding
and raw asset/readback, and verify all required bytes prior to dependent
effects. Gate intents must be durably independently read back *before*
their existing mutations; results immediately afterward. No generic
operator-supplied path/URL/scripts, no private receipts in public workflow
artifacts, no automatic overwrite, cleanup, rollback or publication.
Existing local commands and all stop/quota/CPU/recovery/control gates
remain unchanged and open.
