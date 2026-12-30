# Held background observation: bounded candidate, not quiescence admission

The separate held preclaim readiness already verifies the exact owned current
Worker and Queue, explicit paused delivery, both hard-off controls, no Cron,
empty cohort/marker/recovery counts, exact budgets, original release and
repeat metadata. Its two reads within a single call are not elapsed-time
evidence. In a future protected controller, journal a completed initial
readback and actual clock, hold the same exact configuration exclusively,
wait **more than 32 minutes**, reread it, and keep the entire read interval
within one hour. The 30-minute drain budget covers documented maximum Cron
propagation (15m) plus maximum Cron/Queue invocation wall time (15m); the
extra time permits a quiet tail. Queue pause is not an in-flight cancellation
or a documented bounded propagation barrier.

The candidate here takes two separately genuine held readback brands and
supplied clock references, then rederives two exact private raw background
queries over the same fixed owned Worker and full scheduled/cron/queue
interval across versions. There is intentionally no version query filter;
unexpected observed versions refuse. Zero returned events is permitted,
not inferred complete. Nonzero early reported observations must be successful,
bounded and correlated by native request ID only; reported event timestamp
and wall duration are conservative numeric screening, not an authenticated
invocation start/end interval. Any late, ambiguous, sampled, truncated, malformed,
duplicate, inconsistent, erroneous or changed event set refuses. Only the documented events.count total is
used; undocumented count/cursor/page aliases and positive or ambiguous
continuation signals refuse, as do singular error fields in all selected
envelope layers and a nonzero series bucket count contradictory to the
returned total. Query
references start at least two minutes after the window; two captures
are separated by at least two minutes and the last supplied capture
must be within two minutes of the supplied reference. Existing native
controller reported start bounds are checked if available, not treated
as actual acquisition time. This pure verifier has no query client, workflow,
credentials, wait, storage, control change or actual current authority; its
separate optional acquisition helper is described below.

For real qualification, independently capture actual monotonic/wall-clock
brackets and all query pages/receipt bytes in the protected controller,
prove continuously held control and no unrelated publisher, verify the
full current Worker/version inventory and logs settings, prove actual
account ingestion headroom through the full UTC interval (including
daily reset boundaries), and obtain a positive same-target ingestion
witness and another final current state read immediately before any
effect. Verify any workload/ledger invariants separately; a later
readback cannot establish uninterrupted idleness by itself. No
permissive caller flag can supply those prerequisites. Queue metrics are
best-effort approximate and do not prove physical emptiness; Free
retention expiry is not processing. Typical ingestion latency does not
guarantee finality, and at the Free daily ingestion limit new logs are
not ingested. Neither observed zero nor complete returned pagination
proves absence of unreported events. No supported authoritative global
in-flight/ingestion-finality signal has been established; actual
quiescence and owner/headroom/admission remain unqualified.

Official references: [Cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/),
[Worker duration](https://developers.cloudflare.com/workers/platform/limits/),
[Queue limits](https://developers.cloudflare.com/queues/platform/limits/),
[pause and purge](https://developers.cloudflare.com/queues/configuration/pause-purge/),
[best-effort Queue metrics](https://developers.cloudflare.com/api/queues/metrics/methods/get/),
[query latency](https://developers.cloudflare.com/workers/observability/query-builder/),
[log limits](https://developers.cloudflare.com/workers/observability/logs/workers-logs/),
[ingestion cutoff](https://developers.cloudflare.com/observability/pricing/).

The [native query schema](https://developers.cloudflare.com/api/observability/telemetry/methods/query/) documents events.count as matching event total, the event ID as request pagination cursor, and sampleInterval/count for event-series data. No response cursor or extra count field is adopted as a fallback.

## Explicit source-only bounded acquisition

`acquireHeldBackgroundCandidate` is a separately invoked diagnostic helper,
not a workflow or admission path. It requires two distinct genuine held
readiness brands, the same genuine retained custody, exact unchanged native
controller/source/target and supplied before/after references, plus an
explicit fetch adapter, token, wall clock and monotonic clock. It has no
default transport, credential, clock, wait or scheduling behavior. It derives
the fixed staging account and Worker from the branded custody alone.

A logical event query uses the documented dry event-view request, exact
Worker name and scheduled/cron/queue handler filter, no version or outcome
filter. Each page has at most 2,000 events/8 MiB; five pages and a 32 MiB
total/canonical capture limit apply. The cursor follows only the previous
page's last exact validated native event ID. Every received page passes the
same strict ingestion, sampling, count, event identity/version, cutoff and
metadata validator as the independent pure reader before requesting another
page; a malformed, unstable, truncated or unexpected-version event refuses.
Final log correlation and exact cardinality remain mandatory. No
undocumented response cursor or other count substitute is accepted.

Each request supplies a cooperative 30-second timeout/abort signal to the
trusted adapter and body reader, not a guaranteed deadline for an adapter
that ignores abort. It checks supplied wall and monotonic per-page/overall
brackets (three minutes maximum total, monotonic nondecreasing and no wall
rollback or excessive drift), bounds the streamed body and uses fatal UTF-8
decoding. Original wire JSON is checked for duplicate keys,
including nested objects and escaped-equivalent key names, before a parsed
page can enter shared validation. The bounded scanner uses the same depth
limit and syntax-checked token semantics as the startup SQL diagnostic.
Ordinary equal value strings and repeated keys in separate objects are not
ambiguous. On failure the current adapter signal is aborted;
no retry, next page or successful candidate is produced. The resulting
canonical raw bytes and digest are independently checked again by the
original pure raw verifier. The returned bracket remains supplied reference
only; it does not establish actual native ingestion finality, physical empty
Queue, real quiescence or effect authority. Two distinct observations still
need independent acquisition/interval verification and all other protected
gate prerequisites. The existing background log classifier remains unchanged;
unobserved custom wire types are not silently inferred from Fetch telemetry.

## Explicit supplied-adapter coordination candidate

`coordinateHeldBackgroundCandidate` is a separate no-authority source
coordinator. It accepts genuine retained custody and the exact existing
held epoch-claim context with existing scoped token, explicit native
read/query adapters, manifest loader, wall/monotonic clocks, and explicit
bounded wait callback. No default network, credential, real wait, workflow
or storage exists. The current actual protected controller is unchanged
and remains unavailable.

The coordinator invokes the actual held readiness verifier (not an
injectable readiness assertion), records wall/monotonic references after
completed first readback, requests a fixed 33-minute wait, then records
the second completed genuine readback. Both brands and native controllers
must be distinct yet exactly equal in their retained source/ownership/control
projections and reported native timing. It requests two separate supplied
waits of at least two minutes: one before the first exact all-version
background acquisition and another after its completion before the second.
The same global monotonic/wall bracket is checked across every stage and
acquisition page; short/late waits, rollback, excessive drift, out-of-window
capture, changed/readiness/identity, incomplete capture or ambiguous
response refuse without retry. Cooperative abort signals do not guarantee
a deadline for an adapter that ignores them.

Both complete candidate raw captures are independently re-derived using the
unchanged strict background verifier. A third independent genuine readiness
read must match both earlier observations and the native timing/identity,
and finish within two minutes of the second capture. The strict two-capture
candidate is re-derived again using the final completed readback clock.
The coordinator returns only a diagnostic candidate with supplied bracket
references and no effect authority; its separate process-local reader
returns private copies of the exact raw captures, not actual storage.

No claim is made of uninterrupted hold, physical Queue emptiness, native
ingestion finality, actual observation chronology, available headroom or
owner review. Actual protected authentication, source/target continuity,
independently verified read acquisition, raw durable receipt lineage,
positive ingestion/headroom/owner evidence and all existing admission
requirements remain separate unavailable prerequisites.
