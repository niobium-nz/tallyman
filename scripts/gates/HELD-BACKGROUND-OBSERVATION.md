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
as actual acquisition time. No query client/workflow, credentials, wait,
storage, control change, or actual current authority exists in this module.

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
