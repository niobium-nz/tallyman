# Optional Observability limit status diagnostic

The separate `readObservabilityLimitStatus` helper is source-only and has no
default CLI, workflow, capture/import or gate caller. A future reviewed
operator can supply the existing scoped CloudflareAPI and independently
verified account ID. It performs one fixed GET, with no retry or new
permission. A denial or ambiguity yields `unavailable`.

[Official beta endpoint](https://developers.cloudflare.com/api/observability/usage-limit/methods/get/)
describes a Free plan daily limit in bytes or events, the fraction of events
retained, and a UTC reset for limited Free accounts. It accepts existing
eligible read grants (including Workers Metadata Read-Only); actual access
for the current protected token is untested. Do not request additional
scope. The helper checks the exact documented Free shape and consistent
status, unit, sample fraction and reset. It requires a bounded local
observation bracket within one UTC day; this does not establish provider
freshness. Unknown status fails unavailable, rather than the API's suggested
normal default. Unsupported plan or shape likewise fails unavailable.

`limited` indicates daily quota exhaustion; `restricted` indicates another
retention restriction. Both are negative diagnostic signals. `normal` is
only the reported current status, not complete telemetry or a quota margin.
No response includes actual consumption or remaining capacity. The helper
returns only a category and fixed diagnostic markers, no account IDs, values,
raw messages or credentials. It cannot grant admission, substitute for
complete unsampled invocation evidence, nor change any existing threshold.
No live endpoint or protected credentials tested.
