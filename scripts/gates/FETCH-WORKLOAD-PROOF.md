# Private Fetch workload observation (source candidate only)

`deriveFetchWorkload` and `verifyFetchWorkload` take exact bounded canonical
private collector bytes and their SHA-256. They reuse complete page/count,
unsampled native ingestion, exact scenario/Worker/version/handler and all
invocation metric validation, without altering collector or evaluator.
Every native invocation remains in the private projection; only the documented
`$metadata.requestId` joins invocation and console logs. Distinct event IDs,
consistent optional Worker request IDs, timestamps inside the exact window,
and exactly one workload record per completed observation are required.
Missing workload logs remain explicit incomplete rows, including failed
invocations; duplicate, orphan, malformed or truncated inputs refuse rather
than select a favorable subset. Generic error logs, native outcomes, HTTP
error statuses and reported series errors cannot be discarded as ordinary
successful observations. Native response status is read only from documented
`$workers.event.response.status` when present; absence is unknown and
mismatch against the app's response status refuses. No fallback to messages,
Ray/trace IDs, URL, or event ID as request identity.

The closed app record schema matches the staging fixture producer, including
the exact categorical `remoteJwks` field. Bounded route counters, grid
shape/points/measured count, history rows, asset completion/cache category,
and D1 statement count and known/unknown row metrics are independently checked.
A generic error or nonzero D1 write count is retained as failed diagnostic
evidence. Projected receipt retains only private hashes of native identities,
fixed source/version/window, bounded metrics, categorical fields and counts;
no raw URL, JWT, JWK, token, headers, body, log error text or request identity.
The raw bytes remain separate private evidence.

A representative *candidate* is only a categorical observation from the
supplied bytes, not an accepted workload. Cold-auth candidate requires status,
one SELECT, first module event, and an attributable observed HTTP 200 JWKS
response; physical networking and native platform cold start remain explicitly
unevaluated. Asset candidate records a returned binding response with known
or unknown cache category; it cannot establish physical origin or cache state.
Maximum grid candidate records the exact 9x9 81-point projection, even if all
points are unmeasured; history remains its separate bounded route. Distinct
`grid9x9Candidates` and `boundedHistoryCandidates` counts are mandatory; an
all-history capture has zero 9x9 candidates irrespective of its aggregate
observation count, and neither implies scenario acceptance. Raw reported
first-module/JWKS counts include failed and incomplete observations and are
separate from correlated JWKS observations and module-first JWKS candidates.
Unassociated positive native series error counts suppress representative
candidate attribution without removing any raw invocation observations.
D1 statement limits follow the exact current API routes: status/businesses
one, keywords three (business/config/keywords), history two (business/scans),
grid three (scan/keyword/points), asset/other zero. All actual
provenance, owner/current source, native request acquisition, cold proof and
acceptance remain unavailable. No capture, workflow or evaluator wiring.

Official native schema references:
- https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- https://developers.cloudflare.com/api/observability/telemetry/methods/query/

The official logs reference documents requestId correlation, invocation
metrics/outcomes and optional response.status. Pinned Workers types provide the
known outcome names; unknown outcome strings stay categorical `other`.

## Observed native structured custom-event wire shape

The exact deployed staging Fetch observation source emits the complete
schemaVersion 1 record, but a real private REST telemetry readback used
`$metadata.type = cf-worker` with an object `source` for custom logs. Native
invocation logs remain `cf-worker-event`; custom `cf-worker` and the previously
supported `cf-worker-log` classifier are never counted as invocations.
The same exact metadata request ID, Worker, version, handler, time, truncation,
duplicate and generic error rules apply before joining either custom type.

On the four observed routes `businesses`, `api_other`, `status` and `asset`,
the native structured custom object omitted all four route-inapplicable
fields `gridSize`, `gridPoints`, `gridMeasured`, `historyRows`. The fixed
producer initializes these to null and only changes them on grid/history
routes. The verifier may restore exactly that all-four omission on a
`cf-worker` structured object with the exact other known schema fields.
It never infers positive workload, D1 counts or unknown metrics, and refuses
partial omissions, absent required fields, extra keys, omitted fields on
unobserved routes including grid/history, or omission in the existing
`cf-worker-log` classifier. Full explicit records remain validated by the
original closed schema. No raw capture bytes/hashes are changed. The existing
100 minimum distinct-invocation contract, diagnostics and acceptance hold
remain; the smaller actual sample was only wire-schema evidence.

This correction is scoped to Fetch. Scheduled/Queue custom classifier
handling requires independent observed or documented native shape for those
specific handlers and their own exact workload schema. Do not extrapolate
Fetch's null omission rules to other workload types.

## CPU diagnosis, separate from deployed acceptance

Cloudflare's [performance API](https://developers.cloudflare.com/workers/runtime-apis/performance/)
and [CPU profiling guidance](https://developers.cloudflare.com/workers/observability/dev-tools/cpu-usage/)
explain that deployed timer values advance with I/O, rather than directly
measuring individual CPU-intensive functions. Do not subtract wall times
or instrument them as function CPU. The separately supported
[deployed profiler](https://developers.cloudflare.com/workers/observability/profiling-in-production/)
targets a recently active loaded isolate with traffic during its capture;
it cannot retroactively profile an earlier cold invocation. Local Workerd
profiles and invented JWT/JWKS fixtures can diagnose relative application
work, but local sampling, inspector and transport overhead are not deployed
CPU evidence. Keep authentication, workload telemetry and the representative
native CPU gate unchanged until the exact source is remeasured.

### Optional protected status diagnostic (not the fixture gate)

`diagnosticReadiness` is a separate in-process diagnostic helper with explicitly
supplied trusted read adapters and clocks. The fixed protected wrapper provides
its only intended execution path. It uses the dedicated protected
staging-status-diagnostic native identity and exact current-main
paused release metadata, the same owned staging Access pair and target,
explicit paused Queue, idle controls and unclaimed epoch marker readbacks.
The separate first-attempt manual status-diagnostic workflow checks the existing
protected staging hold, exact native main/environment and independently read
current Actions workflow, attempt-1 run, sole job and currently executing named
preflight step before its second step
receives the existing staging API/Access credentials. The diagnostic step
independently verifies its own named in-progress step before any cloud call and
again after the sample. These are diagnostic provenance checks, not actual
execution evidence or gate authority. The ordinary staging-
readiness workflow cannot invoke this helper. It cannot run when the deployed
release does not match current main. No automatic dispatch or inputs are defined.

One baseline and ten additional fixed authenticated GET status requests are
sequential, no retry, no selectable target/route/count, bounded status bodies
and cooperative 10-second abort per request, plus a 180-second monotonic/wall
refusal fence across the operation. A trusted adapter must honor abortion;
there is no guaranteed deadline for an uncooperative adapter. The exact compact
status contract is checked on every response; generic counts are returned only
after exact private before/after target, active version, journal, controls,
Queue and native source checks. No credentials or raw private response are
returned, and no usage analytics, storage, mutation or provider request occurs.
These eleven status reads are diagnostic observations only, not representative
100-request measurements, shared-account quota headroom, workload acceptance,
ingestion finality, physical quiescence or admission.
