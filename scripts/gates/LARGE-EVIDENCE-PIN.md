# Retained large storage proof (source-only)

A future protected staging runner receives the separate private metadata pin
`TALLYMAN_GATE_EVIDENCE_LARGE_PROOF_PIN`, strictly compact JSON up to 4 KiB.
Exact fields: schemaVersion 1, numeric repositoryId/ownerId from the independently
verified small proof, runId (positive canonical decimal string), runAttempt 1,
headSha, private releaseId, exact derived tag, targetCommit, assetId, fixed
fictional asset name/size/SHA256. No credentials, paths or arbitrary asset names
belong in the pin. The private evidence token and public GH token are still
separate protected inputs.

The helper requires a real branded retained-small-proof result for the same
current main source and private repository/owner, verifies successful native
manual first-attempt large proof workflow/job/exact step (within 14 days),
checks exact #28 reviewed historical blobs, and exact reviewed current
blobs (only the explicitly pinned compatible bounded non-telemetry record
adapter successor may differ), then
uses only the existing pinned large store's exact draft release/asset GET and
deterministic raw bytes. The successor adds only a separate digest-addressed bounded record kind;
its fictional proof behavior is unchanged. The historical #28 proof stays
exact, and a future proof using different historical code requires explicit
separate review. Do not auto-approve arbitrary current blobs. Current
main is independently checked before and after; identifiers stay in private
memory. No proof writes, workflow or live calls are made by this draft. A
verified proof does not establish custody, acceptable budget or gate acceptance.

## One-shot custody runner (source only)

After actual small and large proof and raw route qualification, use a fixed
manual attempt-one staging main-only protected runner with shared
`tallyman-cloudflare` serialization; no user-supplied paths, arbitrary URLs,
fixture, epoch or Cloudflare mutation. Require independently trusted current
controller/main, exact passed original release run and active paused isolated
resource target, both genuine proof brands, and exact official native archive
metadata. Acquire the three exact original raw ZIPs with the separately
reviewed bounded adapter and verify sealed source checkout/migrations and both
matching original receipts with the custody verifier. Recheck current source,
resource target and proof pins before effects. Derive one immutable private
resource-target slot, independent of run or output path. Exclusively persist
and independently re-read private intent carrying exact original source/run,
native ZIP IDs/sizes/digests and target; refuse any prior intent/result and
never auto-replay. Create-only private draft asset for the original release ZIP,
reopened nofollow and hashed against native metadata, using exact bytes.
Store the two smaller original receipt ZIPs in fixed create-only private slots
(with independently reviewed bounded storage fit), verify exact readbacks and
durably create/read the result linking all three raw archives and immutable
intent. No reconstruction or substitute of extracted files. No further
gate/phase or fixture authorization; actual route, storage receipt namespaces,
size bounds, orphan handling and protected runner code require independent
review. The combined source implements the fixed runner and named original Release upload steps. No actual acquisition, dispatch or durable custody result is established by source tests.

A future consumer must independently verify the exact current controller commit/run/attempt/repository identity bound into both immutable intent and result, and exact native protected custody job and named step success. A retained result alone is not acceptance: the final source/target/proof fence can refuse after result creation. Original Release run IDs remain separate; no retry or automatic promotion of a failed controller result.
