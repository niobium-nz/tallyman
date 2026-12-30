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
external digest-reference slots total 22: twelve quota proof digests,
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
