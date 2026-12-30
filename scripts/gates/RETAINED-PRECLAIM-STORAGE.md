# Retained preclaim five-record storage readback (not admission)

The separate, injected-adapter-only reader `verifyRetainedPreclaimStorage`
requires a genuine retained original custody brand and its exact private
repository identity. It has no default network, writer or workflow. It
reads only the five fixed `preclaim/{intent,headroom,quiescence,review,result}.json`
paths from the same pinned private `main`. Each must have a unique first-add
single-file commit, a direct parent (beginning at the custody result), prior
path absence, exact Git blob and raw byte SHA, independent current Contents
readback, canonical bytes and the old closed candidate record schemas.
The result must be the exact pinned branch tip. The owned private repo and
branch are independently rechecked around each read and after validation.
Responses are bounded, fatal UTF-8 and duplicate-key checked; no redirects,
pagination or replay. Tokens never appear in output.

The shared pure preclaim linkage validator preserves the old epoch-envelope
candidate byte rules. The storage reader uses the **recorded** completion
time only for checking candidate time ordering and quota arithmetic, not
freshness, native acquisition, metered usage or proof of owner review. A new
process-local storage-only brand returns generic qualification dispositions and
exact private receipt associations; the separate reader returns defensive
byte/receipt copies of the five fixed records only.

No native historical preclaim workflow, actual raw-role storage/asset
association, independent owner review, measured quota headroom, physical
backlog/quiescence or ingestion finality is established. There is no actual
claim, hold change, D1 operation, service mutation or gate admission.
The existing epoch writer refusal remains unconditional. Any future
historical preclaim-to-epoch reader must independently prove terminal native
preclaim execution and exact contiguous epoch intent parent and chronology;
a current-tip storage proof cannot be silently reinterpreted as that
historical admission.
