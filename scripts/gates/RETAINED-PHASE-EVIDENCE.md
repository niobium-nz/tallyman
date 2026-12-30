# Retained epoch and phase evidence (source-only)

No controller, workflow invocation, live read, mutation, provider action or
owner authorization is created by this source. Actual admission must obtain
fresh fixed D1 marker rows, independently verify the protected held metadata,
current owned source/target and private custody, current quiescence and
headroom, and review actual owner evidence. The pure retained-evidence brand
compares the supplied exact D1 claim rows with independently retained bytes and
the successful native controller; it **does not prove the rows came from a
current live read** or that the owner proof digests represent genuine data.
Reverify every use. No arbitrary booleans, latest-run selection, blanket retry
or automatic step advancement.

Future fixed resource-global claim paths are `epoch/claim-intent.json` and
`epoch/claim-result.json`. Intent compact JSON plus newline has exactly
`schemaVersion:1,state:claim_intent,target,targetDigest,original,
custodyResultReceipt,controller,ownerProofDigests,createdAt`. Original retains
commit, original Release run/attempt, artifact/bytes digest, original version
and raw release record digest; custody is the genuine retained-custody result
receipt. Controller is exact current main commit, canonical native run ID,
attempt `1`, public repo ID. The owner proof digests are closed headroom,
quiescence and review digests, **not** authority. The D1 claim binds the exact
raw private intent SHA-256 and creation time. The fixed compact result is
`schemaVersion:1,state:claimed,controller,targetDigest,original,
custodyResultDigest,intentDigest,intentReceipt,claimDigest`; its independent
creation commit follows the intent. Future native claim workflow must be
`.github/workflows/staging-gate-epoch-claim.yml`, name `Protected staging gate
epoch claim`, job `epoch-claim`, named step `Claim exact held staging gate
epoch`, exact successful current-main first manual attempt and native `display_title`
`Tallyman staging gate epoch claim`. No such live
workflow is added here.

Each retained phase has fixed `phases/<phase>/phase-intent.json`, fixed
slot-manifest and data names from `PHASE_EVIDENCE_LAYOUTS`, and
`phases/<phase>/phase-result.json`. The rehydrator requires genuine retained
custody, the above retained epoch evidence, and either that first epoch result
or an independently rehydrated exact predecessor phase proof from the same
claim. The phase binding must link its SHA-256, original source/record/version,
custody result, controller and private owner/repo. The fixed `phase-sequence.mjs` checks the exact ordered 32-phase fixture/capture prefix, all distinct current-main native run identities (including the original, custody, and epoch), exact predecessor result digests, and one stable private-main head across the epoch and all phase reads. It proposes only the next exact writer binding. Current invocation authority, live owner/control evidence, recovery, closure, and actual phase execution remain separate; this readback alone does not admit an operation.

Unique path-filtered creation history on stable private main, one parent and
only the exact added path, absence at that parent, exact canonical raw JSON
and original/current Contents bytes are checked. Within a phase the intent,
small data, slot manifest and result form the exact creation-parent chain;
large assets do not create private-main commits and must remain in the original
verified custody draft, with exact digest/size and record/telemetry class. The
result must cover every mandatory slot and respect optional order. Periodic
independent owner evidence between phases is not presumed to be a direct Git
parent; phase lineage is explicitly bound to its predecessor result digest.
The native source must be `.github/workflows/staging-gate-phase.yml`, name
`Protected staging gate phase`, job `gate-phase`, named step `Execute exact
held staging gate phase`, exact current-main first manual attempt with native
SUCCESS and exact independent `display_title` `Tallyman staging gate phase: <phase>`
from the reviewed fixed `run-name` expression. This binds the phase to the
actual native dispatch, not only to its private receipt; the prospective
workflow must use that exact reviewed expression. A result that exists after a failed final live fence cannot qualify.
No native artifact download is made by this reader. No current original
artifact expiry assumption, rebuild or reseal.

`isVerifiedRetainedPhase` brands only a real successful native proof with exact
retained bytes. `readRetainedPhaseSlot` and `readRetainedQueueFacts` return
fresh private Buffer copies, not mutable references. The latter only admits
the fixed `capture-queue-facts` record slot and 4 MiB facts limit. A future
collector must independently revalidate real held/source/owner and predecessor
before using it. Never log IDs, URLs, raw evidence or credentials. All tests
are fictional native/private API mocks and an exact locally created archive.
