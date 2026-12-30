# Retained original custody (source-only building block)

The next fixed protected staging phase controller may call
`rehydrateOriginalCustody({target,source,recordDigest,repositoryId,smallProof,largeProof,ghToken,evidenceToken,ghFetch,evidenceFetch,sourceRoot,privateRoot})`.
There is no CLI, workflow, deployment, active gate, or new credential.
Caller must independently verify the exact resource-global target and original
paused release provenance (not a later fixture deployment), freshly verify both
existing proof pins, verify exact current main and protected execution, and
supply trusted clean checkout and exclusive local private temporary root.
A passed helper is not headroom, quiescence, CPU, recovery, or gate acceptance.

The helper derives the fixed cohort scope, discovers only the fixed result,
intent and two binary receipt files via bounded exact path-filtered history at
one stable private main, verifies one creation commit/one added file/one
parent and exact original blob plus current main bytes with the existing
Contents adapter and pinned private repository+owner identity. Ambiguous
history or missing/altered files stops. The append sequence must form the
single-parent intent → staging receipt → production receipt → result chain,
and the retained draft release must target the intent's creation commit.
This explicitly assumes no concurrent other private repository changes
during the original append; owner/admin mutations are not impossible.

Both records must match strict canonical JSON and exact target/source/controller
and original artifact/bytes/record digests. Read only the exact named native
custody workflow/run/attempt-1/job/step; completed/success is mandatory even
when a final result exists. The native workflow repository/head and current
main must equal the exact source. There is no latest-run selection. Original
record creation was performed by a separately reviewed protected controller:
the repository history alone is not an independent signed execution log, and
the helper requires native success in addition to raw records.

The original raw sealed ZIP is restored using the existing large read-only
adapter, its two original raw receipt ZIPs using the existing Contents
adapter. All must match the original native artifact metadata retained in the
intent, including distinct IDs, original matching release run/head and native
size/SHA. Original artifact expiration is irrelevant only here: the intent
records the original acquisition-time `expired:false` and exact UTC expiry,
and the actual retained raw bytes are verified independently; the helper
never downloads or queries the original public artifact. No rebuild/reseal,
new files in the checkout, or substitution of extracted files for raw archive
identity. Exclusive private temporary raw files and the existing complete
source/lock/migration/archive/receipt verifier are used. Final private main
and exact native controller remain unchanged. The returned directory is
private and must be removed by the phase controller in its `finally` block;
failure after local allocation removes only this helper's temporary directory.

Only fixed GitHub API GETs and the existing already-reviewed private asset
download are used; no authentication headers are sent to CDN redirects.
No private outputs, raw response logs, writes to GitHub or Cloudflare, or
actual workload. Fresh proof pins must exactly match the custody intent:
renewing/replacing either during the epoch needs separate reviewed design,
not an automatic fallback. Before any phase effect a future fixed controller
must also verify the external hold, D1 epoch/phase state, owner evidence,
durable phase intent and all actual safety constraints.

The original Release may be any exact positive canonical native attempt;
only the separate custody controller must be attempt 1. Artifact names and
the original sealed/receipt manifests retain that original attempt unchanged.
The returned result is deep-frozen and branded in memory with
`isVerifiedRetainedCustody(value)`; copying its fields does not transfer
provenance. The brand identifies this successful verification only, not
ongoing filesystem integrity: the consuming controller must preserve
exclusive private custody and reverify bytes before an effect.
