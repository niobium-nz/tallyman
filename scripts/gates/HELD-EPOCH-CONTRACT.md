# Held epoch contract draft (fictional-only)

This pure helper proposes exact claim/closure rows for future reviewed controllers.
It has no CLI, workflow, Cloudflare adapter, credentials, remote call or effect;
it is not a live admission result. The external hold stays held until explicit
closure is independently proved and authorized. No retry, reclaim, replacement
or automatic closure is provided. The fixed claim INSERT is exercised only in
an in-memory SQLite fixture with the repository migrations. It applies the
D1-side checks atomically; this first-ever epoch requires no existing scan/job
rows (even terminal), recovery reservations (even zero-value tombstones),
recovery evidence (even reviewed), or recovery slots, without deleting history.
The result verifier requires the actual branded in-process proposal plus both
the full returned INSERT row and complete fixed marker readback. This cannot prove the actual Worker hard-off binding,
exact owned Queue paused state, external hold, original artifact custody,
owner/quiescence/headroom, active version, or private receipt provenance.
The existing D1 marker schema does not store the deployed version ID. The
future held-phase admission must verify original full source/version and
retained private intent/custody proof outside the D1 row; this pure helper
never brands those external facts. Those must be independently verified by
the separately reviewed future caller,
before any effect, with exact source and private receipt digests. A missing,
partial, stale or ambiguous result must stop without replay. D1 rewind does not
authorize replacing the one-shot private journal or external held state.
Closure is deliberately only a row proposal, not SQL; its private restoration,
quiescence and ledger receipts are still independently required.
