# Native startup / invocation CPU diagnostic (not acceptance)

[Cloudflare's new runtime metrics](https://developers.cloudflare.com/changelog/post/2026-12-16-new-workers-metrics-page/)
distinguish startup script evaluation CPU and isolate-start invocations from
ordinary invocation CPU. The existing account's separately authorized
read-only SQL catalog and bounded staging observations reported the
`events.workersInvocations` adaptive dataset, with `startupCpuTimeUs`
recorded on first completion of a new isolate and excluded from `cpuTimeUs`.
This isolated helper does not perform a query or reproduce actual account
values. The observed typed metadata and numeric/string wire types are pinned for
all nine unchanged columns. The exact native timestamp rendering was not
retained in the sanitized observation. To avoid guessing any timezone,
the proposed query instead uses the supported SQL function
`toUnixTimestamp(timestamp) AS timestampUnixSeconds`. This transformed
column was subsequently observed as UInt32 by a bounded read-only query of
the current paused staging Worker. Six rows with sampleInterval=1 and
abr_multiplier=1 were returned; the separate native Logs view had seven
invocations in the same time window. This verifies the transformed native
column representation, not sample completeness, individual association, or gate
qualification. The UInt32 Unix-seconds result is documented by [ClickHouse](https://clickhouse.com/docs/reference/functions/regular-functions/date-time-functions#tounixtimestamp),
and the function appears in the [Cloudflare supported functions](https://developers.cloudflare.com/analytics/sql-api/sql-reference/functions/).
Only that exact typed numeric result and UTC window are accepted; an
untransformed DateTime, text, or any alternative encoding refuses.

The [SQL API](https://developers.cloudflare.com/analytics/sql-api/query-api/)
documents account-path scoping, parameter bindings, inclusive request time
ranges and typed FORMAT JSON. The descriptor fixes staging Worker, exact
supplied version, fetch, non-preview, ten columns (one transformed), timestamp order and a
101-row limit over at most one hour. No arbitrary SQL, URL, account
enumeration, filter changes, offset or retry. Supplied target identity and
raw digest are only bindings: a future independently reviewed controller
must prove the actual account/ownership/version, exact native request and
response custody. There is no such caller or transport here.

The receipt preserves every returned row, unknown/failure statuses, positive
startup, ordinary CPU at and above 10000 microseconds, and startup above
10000 microseconds as separate observations. Neither CPU field is summed
or substituted for the other. UInt32 CPU and canonical decimal UInt64 wall
time are validated without lossy conversion. Equal timestamps and identical
row projections are retained; the dataset exposes no request ID. There is
no correlation to application workload/JWT logs, cold-auth scenarios or
physical isolate identity.

The [dataset sampling rules](https://developers.cloudflare.com/analytics/sql-api/datasets/)
explicitly distinguish individual sampled event rows from weighted aggregate
results. Even sampleInterval=1 and abr_multiplier=1 with a matching
rows_before_limit_at_least value do not establish complete telemetry or
ingestion finality. If metadata, clipping, response scope, timestamps, row
shape, sample indicators or exact-byte hash differ, no verified diagnostic
receipt is produced. Raw bytes remain separately available to a future private
diagnostic recorder; no failing status is filtered out. Zero rows do not
establish zero invocations, and successful statuses with observed CPU above
10000 microseconds do not relax the existing gate.

This is private source-only evidence, not a replacement for the existing
complete native invocation/workload gate, exact daily quota or actual
quiescence. No gate authority, workflow, storage, mutation or credential
change, live request or platform acceptance.
