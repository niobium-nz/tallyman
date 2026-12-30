# Prospective unclaimed background candidate (not admission)

The separate `coordinateUnclaimedBackgroundCandidate` builds two exact
raw telemetry byte candidates for the future unclaimed preclaim evidence.
It is not a workflow, live wait, native acquisition or authority. The
existing held background wrappers are unchanged in guard, result brand,
fixed selector, raw byte format, timing bounds and refusal behavior. Only
private common fixed query/parser and bounded sequencing internals are
shared; no public caller-selected mode, query, target, version filter or
brand exists.

The new coordinator requires genuine retained original custody and the
explicit prospective [unclaimed readback](UNCLAIMED-PRECLAIM-READBACK.md)
native-only context, separately authorized fixed Cloudflare read adapter
and nonsecret owner/client identity metadata. A separately authorized
telemetry-read adapter receives only the internally constructed exact
account endpoint and fixed dry all-version scheduled/cron/queue event query
request, with cooperative abort; no token, credential discovery, default
transport or authorization header is supplied by this wrapper. The actual
secure native-step/Cloudflare adapter integration remains unavailable and
requires separate review. Never filter a full writer context to conceal
credentials from native verification or infer permission from a supplied
adapter.

Before and after a supplied 33-minute wait, the coordinator calls the
actual distinct unclaimed strict readback, not a caller-provided readiness
assertion. Both complete read groups and independent current native
metadata must match, including exact private environment/step projection,
reported start and custody/source/target. Two fixed raw queries follow,
each after a supplied wait of at least two minutes and with the same
bounded parser used by the held query: five pages of at most 2,000 events,
8 MiB/page and 32 MiB total, exact native cursor from the previous event,
strict count, ingestion metadata, duplicate key/event and foreign version
refusal, no retry or unknown native wire inference.

A common supplied wall/monotonic clock bracket checks read completion
(2 minutes), query acquisition (3 minutes, cooperative 30-second page
abort), the fixed separation/quiet-tail windows, no rollback or greater
than one-second drift, and a 75-minute overall diagnostic limit. A third
independent genuine unclaimed readback must match both earlier observations
and finish within two minutes of the second capture. Each native reported
start must be present and precede the supplied read-completion reference.
These are supplied clock references only, not actual acquisition timing,
continuous hold or physical quiescence. Uncooperative adapters are not
guaranteed to honor abort. The separate future one-hour preclaim-to-claim
acceptance fence remains unchanged; this diagnostic limit does not qualify
an observation for that acceptance window.

The distinct non-authorizing unclaimed coordinator brand stores private
defensive copies of the two exact raw capture candidates, with their
digests and supplied references. The fixed raw record format is the same
as the existing first/second raw telemetry roles; no actual before/after
control receipt digest is fabricated. A separate future retention writer
and raw-role association must independently establish those receipts,
native acquisition/ingestion finality, metered quota proof, actual owner
review, physical backlog/quiet and all required admission controls.
Held and unclaimed brands cannot be substituted. No actual workflow,
storage write, credential, provider activity, D1 write, hold transition,
fixture or activation is added. All tests use invented local files,
synthetic query responses and supplied fake waits/clocks.
