# Epoch claim envelope serialization proposal

The existing retained reader requires exact compact JSON plus newline for
`epoch/claim-intent.json` and `epoch/claim-result.json`. This pure producer
constructs those exact candidate bytes using genuine retained custody,
closed held preclaim observation, and a separately rechecked same
controller brand. It binds the full original source, record digest, target,
custody receipt, and three owner-proof byte hashes; it does not invent an
actual owner proof.

The proposed future five fixed preclaim records are supplied with their
candidate private Contents receipts and direct parent chain from custody.
The exact canonical bytes, SHA256/Git blob SHA, private repo/owner, fixed
path, unique commit, same scope, prior separate controller, timestamps,
owner-proof cross-reference hashes, and completion receipt linkage are
checked. The existing bounded headroom policy checks the twelve supplied
typed candidate quotas again. These byte/receipt shapes do **not** establish
actual Git history, native historical preclaim completion, raw account
quota provenance, ingestion finality, actual quiescence or independent
owner review: those genuine proof brands and acquisition paths remain
missing. The candidate records intentionally declare qualification
not evaluated. This is not a new accepted owner proof schema or a
replacement for the eventual protected retained witness reader. A separate
[storage-only preclaim readback](RETAINED-PRECLAIM-STORAGE.md) now validates
the actual supplied private Git readback lineage, without native historical,
raw proof, owner or admission qualification.

The D1 claim proposal remains internal to the existing pure claim
contract. The copy accessor returns candidate row/intent bytes only, never
executes a statement. The result proposal requires exact intent bytes in
the supplied next receipt and both exact returned and independent
readback rows through the existing verifier; its private result bytes
can be compared with a supplied next receipt. Owner/native/storage
provenance remains unevaluated even then. No actual private store,
network, D1 execute, hold mutation, command, workflow, credential, or
effect authority exists. The actual writer entry unconditionally refuses.
