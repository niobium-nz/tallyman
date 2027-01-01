# One-shot staging gate epoch admission contract (source only)

This is a read-only admission contract with source-only ordinary staging
Release and infrastructure apply integration. It does not create an epoch,
update GitHub settings, run a fixture, restore D1, deploy, add credentials,
or close #10/#11. No actual external hold configuration or deployed
admission result is established by this change.
All validation in this change is fictional. A successful predicate means
only that this particular gate-epoch blocker is absent; it is not release
approval, permission to bypass existing gates, or deployed acceptance.

## Independent external hold

A multiday gate spans multiple GitHub-hosted jobs. The existing shared
`tallyman-cloudflare` concurrency prevents overlapping workflow jobs but
does not protect the gaps between them. Normal main pushes may initiate
Release. D1 Time Travel can rewind audit rows, so a D1 guard alone is not
safe even with permanent audit event types.

Use one owner-controlled **protected staging-environment metadata secret**,
`TALLYMAN_STAGING_GATE_HOLD`, with exactly one of these non-identifier values:

- `unclaimed-v1`: initial one-shot epoch has never been claimed; ordinary
  staging mutation still requires explicit absence of all gate epoch rows.
- `held-v1`: no ordinary staging Release or infrastructure apply. This is
  independently authoritative even if Time Travel removed every D1 row, or
  the existing incident `RECOVERY_LOCK` was legitimately cleared.
- `closed-v1`: only after explicitly reviewed durable closure; ordinary
  admission requires the exact matching D1 claim/closure pair. Missing,
  rewound, malformed or inconsistent rows still refuse.

Unset/empty, unsupported, inaccessible or malformed values refuse ordinary
mutation. Never reset held or closed to unclaimed. No auto-expiry, lease
reclaim, automatic closure or automatic re-open. This is only one MVP epoch
for the existing owned staging resources. Future epochs require a separately
reviewed append-only transition design. No new paid service or new credential
is justified.

Use existing protected environment delivery only after independently
verifying exact staging environment/main protection and absence of a
same-name higher-scope fallback. GitHub environment secrets are read at job
start, unlike repo/organization secrets queued earlier; verify no ordinary
mutating job already started with an old value, and no queued legacy
workflow may bypass the new code, before entering or changing the hold.
The shared concurrency group remains necessary. Set/readback the hold
through the owner's existing authorized GitHub configuration service in a
verified idle maintenance gap; the future workflow must not acquire an
environment-write permission or automatically modify the hold. A fixed
read-only protected status check must confirm held before admitting the
actual epoch. Environment-level configuration variables have availability/
precedence caveats during workflow evaluation, and their direct REST read
requires Environments read; do not presume that permission on the existing
workflow token or add it. Use environment metadata delivery, with owner
verified uniqueness, and expose at most categorical status. See GitHub
[secret precedence and timing](https://docs.github.com/en/actions/reference/security/secrets),
[configuration variable timing](https://docs.github.com/en/actions/reference/workflows-and-actions/variables)
and [environment variable REST permissions](https://docs.github.com/en/rest/actions/variables).

These checks cannot defend against an authorized administrator deliberately
changing the setting, D1, source or repository history. Owner administration,
no out-of-band mutation during the protected session, exact source review,
and independently verified private custody remain required. The hold is not
a backup and does not replace the incident recovery lock.

## Exact global identity and append-only D1 journal

The pure helper requires already independently verified exact staging
account (canonical lower-case 32-hex), Worker name
`tallyman-staging`, immutable service/script tag from exact service
readback, ownership marker `tallyman:v1:staging`, database UUID and Queue
32-hex ID. Resource IDs must match the exact committed staging ownership
manifest and distinct peer resources; this pure module cannot prove real
ownership from strings alone. Independently verify native identities and
canonicalize hexadecimal account, database UUID and Queue IDs to lower-case
before constructing the target, rejecting noncanonical values at the pure
boundary. Keep the exact case-sensitive service/script tag, including any
underscores or hyphens, from the verified native service; do not normalize it
or substitute a Worker version ID. Hash the fixed ordered domain-separated array
of those identities with SHA-256. No source SHA, run ID, date, epoch input,
planned window or Worker *version* is part of the resource identity.
Changing a resource does not authorize an automatic replacement or reopen.
Do not log the target or its identifiers/digest.

D1's existing `audit_events` has `id TEXT PRIMARY KEY`, event type,
subject ID, integer creation time and `details_json CHECK(json_valid(...))`.
The only routine audit deletion is the explicit `EPHEMERAL_AUDIT` allowlist
in `src/worker/retention.ts`, used by `operations.ts`, after 90 days. These new types are not in it.
Time Travel can still erase or restore these records.

Fixed D1 IDs (never include a new run or date) and types:

- `staging-gate-epoch-v1-claim` / `staging_gate_epoch_claim`
- `staging-gate-epoch-v1-closed` / `staging_gate_epoch_closed`

Both have subject `staging-gate-epoch-v1`. Future writes will be single
create-only INSERTs with guarded predicates, no UPSERT, UPDATE, DELETE,
automatic retry or fabricated restoration of an ambiguous record.
The exact claim JSON fields are `schemaVersion:1`, `state:"claimed"`,
`targetDigest`, `sourceCommit`, `releaseRunId`, `releaseRunAttempt`,
`artifactDigest`, `bytesDigest`, `privateIntentDigest`, `createdAt`.
Both times are Unix seconds; row time equals JSON time. Source is the exact
original tested/current release commit and identifiers of its original
successful run/attempt. Artifact digest is from the original sealed
manifest; bytes digest is original bundle/assets digest. Private intent
digest is of the exact durable independent claim intent bytes, not a flag.

The exact closure JSON fields are `schemaVersion:1`, `state:"closed"`,
`targetDigest`, `sourceCommit`, `releaseRunId`, `releaseRunAttempt`,
`artifactDigest`, `bytesDigest`, `claimDigest`,
`privateClosureIntentDigest`, `restorationReceiptDigest`,
`quiescenceReceiptDigest`, `ledgerReceiptDigest`, `createdAt`.
The original source/run/attempt/artifact/bytes and target fields match the
claim exactly; `claimDigest` is SHA-256 of the **original exact compact
claim details_json bytes**, not a reconstructed object. Restoration,
quiescence and ledger receipts must already exist as actual verified private
evidence before the D1 closure write. No future closure result hash can be
included before the result exists. The separate durable private closure
result will bind the exact D1 closure bytes. The closure is a containment
state distinct from measurement acceptance; a failed gate can be safely
contained only by separate explicit reviewed closure.

The current module makes exactly one fixed bound SELECT using the two IDs,
two types and subject (OR), limit 3 to detect extras. It refuses any
unclaimed state with rows; closed needs exactly one claim and one closure,
with closed shape, positive time, exact row identity, compact JSON,
source/target/artifact/digest bindings and nondecreasing timestamps.
Missing/denied audit table or response is not absence. Orphans, extras,
duplicate rows, unknown types, malformed content and rewound pair refuse.
Held or unknown refuses without a D1 query. No epoch write or mutation is
implemented. The result contains only categorical state and ordinary
admission for this blocker, not raw rows or IDs.

## Future ordering and exceptions (epoch lifecycle not implemented)

1. Before epoch admission verify independently the exact original artifact
   custody, retained small and large private storage proofs, current-source
   admission, actual pauses and no unrelated work, full fresh UTC headroom
   and actual owner-reviewed quiescence. Establish the external held state
   before any epoch claim intent or fixture mutation.
2. Derive the resource-global private namespace from the exact target (not
   from source/run/time); persist the one-shot independent private claim
   intent create-only and verify exact bytes. Re-check current main,
   ownership, both pauses/queue/Cron, capacity and genuine quiescence.
   Future D1 claim INSERT must transactionally require exact operational
   pause, inactive recovery, development/production spending controls,
   no enabled businesses/schedules/unfinished jobs, exact original release
   and absent global marker. Read back exact result and persist independent
   private claim result before any fixture effect. Lost response or missing
   receipt leaves held; no automatic reclaim or resend.
3. Every fixed phase restores the exact predecessor private/D1 receipt and
   global claim, verifies the still-held external state, and rechecks exact
   current main, approved controller source, actual target/version and
   applicable fresh headroom/quiescence. Create-only private phase intent
   must be independently read back before effects; persist verified result
   immediately. If main moves between jobs, the held external state still
   prevents normal Release; refuse new fixture work on a different source.
   Explicitly reviewed containment may use current trusted code compatible
   with the exact original artifact; never silently continue an epoch under
   new application bytes.
4. The ordinary staging deployment source now refuses held or unverified external
   metadata before cloud/D1 pause/journal/migration/upload. On the established
   staging target, explicit unclaimed/closed requires the pure D1 guard
   after exact read-only target resolution, before first mutation, and again
   at existing native rechecks. Current release's inspected Worker origin
   precedes D1 reads, then D1 recovery query precedes pause; retain that
   order. The ordinary staging infrastructure source likewise refuses before
   reconcile writes or ownership checkpoint persistence; read-only plan
   may report hold. The production path is not changed; staging Release
   failure prevents its dependent production job. Direct CLI/library
   entrypoints need the same guard, not just a workflow condition.
5. Emergency pause remains available independent of missing/held/rewound
   epoch evidence: only hard-off/D1 pause and existing controlled
   containment, never resume or activation. Existing incident recovery
   lock and Time Travel procedures stay separate. Same-artifact restoration
   must be a distinct trusted operation, not an ordinary Release escape:
   held with exact valid D1/private epoch and phase receipts, original
   sealed artifact/run/attempt, stopped cohort, genuine quiescence, fresh
   headroom, exact source and ledger preservation, existing recovery and
   native upload-origin checks. A rewind before the global claim invalidates
   further phase acceptance; private claim and external hold remain.
   Resolve actual recovery under existing incident controls and separately
   reviewed exact marker reconciliation/contained abort, never replay the
   claim. For planned Time Travel evidence, choose exact reviewed bookmark
   that preserves the claim if the acceptance plan requires continuity.
6. Explicit closure while held: persist/read back exact private closure
   intent and supporting restoration/quiescence/ledger receipts; verify
   original artifact restored, both pauses, Queue delivery paused, Cron
   absent, no active recovery or unfinished work, genuine quiescence,
   durable accounting preserved and exact claim lineage. Insert the unique
   D1 closure once, with exact claim and current guarded predicates; read
   back exact row, persist/read back independent private closure result.
   Only after independent review may the owner change external held to
   closed and verify the protected state. Failure at any step leaves held,
   even if the D1 row or private result appeared. No automatic close,
   retry, reset or new epoch. After close, a D1 rewind removing claim or
   closure still blocks ordinary work; require separately reviewed
   reconciliation from retained exact private receipts, not re-open.

## Artifact custody remains a separate prerequisite

The approved original GitHub artifact ZIP exact bytes are not provided by
this module. GitHub's documented Actions raw artifact ZIP API redirects to
short-lived storage; the exact approved safe storage-origin policy must
be independently proven before using a raw route, with no credential
forwarding or guessed host. The separately proposed pinned official
download-artifact action cross-run route extracts original sealed file
bytes, not the original ZIP. Independently verifying all exact extracted
files against the original sealed artifact and successful Release receipts
can be a useful alternate custody design, but it is **not approved as a
substitution** for the original ZIP and requires exact separate review.
No rebuild, reseal, repackage-as-original, public private-evidence artifacts,
or guessed redirects. No source/receipt acquisition or workflow change in
this contract.

## Ordinary staging Release integration in this draft

The staged workflow provides the explicit protected staging metadata secret
to the early preflight and deploy step only. Before a future normal Release
the owner must independently establish exact `unclaimed-v1` for the never
claimed existing target (and no same-name broader-scope fallback), or a
reviewed `closed-v1` following valid closure; missing is not a default.
The function-level Release check refuses held/unknown before any API read.
After existing ownership/isolation/origin/recovery readbacks, it requires
the exact service ownership marker and canonical target IDs, then runs the
fixed epoch SELECT before D1 pause/journal/migration/upload. It verifies
the same epoch snapshot at both existing native pre-migration/upload fences.
A fresh bootstrap is accepted only under explicit unclaimed, exact hard-off
five-binding maintenance predecessor and absence of all four relevant
tables; pre-migration it must remain fresh, after migrations the audit table
and exact empty epoch result are required. Established missing or partial
unverified audit state refuses. Ordinary production is unchanged.
Legacy local same-artifact restoration is restricted to explicit unclaimed
and no epoch rows; it cannot escape the active hold. Future held-epoch
restoration needs separate branded private epoch/phase integration.
Emergency pause remains untouched. No external setting is changed here,
and this staging-only integration is insufficient for actual epoch admission
until infrastructure guard, custody and claim/closure workflows are reviewed.
