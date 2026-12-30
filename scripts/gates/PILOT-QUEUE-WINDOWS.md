# Pilot Queue full observation and deterministic windows (proposal only)

This new pure verifier is deliberately outside the current protected
workflow/phase graph. It performs no query, upload, deployment, Queue effect,
or gate acceptance. The future fixed controller must add a separately
reviewed one-time full-pilot observation phase after successful pilot
activation, stop, explicit Queue pause and genuine owner-observed invocation
quiescence. It must retain native successful phase receipts and complete
original raw observed telemetry, exact canonical prepared/activation/stop/pause
bytes, the fixed full D1 terminal job projection and genuine quiescence
evidence. The verifier takes these seven private canonical byte streams and
their independently verified SHA-256 digests, not a naked Boolean. Supplied
digests and a structured quiescence receipt do not establish actual source
provenance or owner review by themselves.

The full raw plan is fixed to `queue_near_limit`, observed-count mode,
exact active pilot Worker version derived from the original retained
artifact, from the exact activation time to the closed observed quiescence
time. This is not the original paused release's different Worker version.
The verifier requires complete unsampled stable pagination, exact 245
unique invocation IDs, exact canonical 245 synthetic D1 jobs (once-attempted
fixture rank 7, saved result, fixture sample task identity/cost), and exactly
one matching completed provider-result workload log per invocation. Every
canonical job/attempt/delivery/publication is used once. The synthetic
provider sample cost is not an actual charge or billing proof.

All samples are retained including CPU boundary/exceededCpu and failure
outcomes. They are sorted by timestamp, then ID only for deterministic
ordering within a non-split tie. First and second 100 windows are contiguous
and non-overlapping, with the next invocation timestamp minus one millisecond
as the previous window's end; the final 45 remain explicitly accounted for.
Timestamp ties at either split refuse. Any correlated log crossing either
boundary refuses, rather than silently excluding a result or assigning it
to another invocation. All windows include every original invocation and
all matched logs in their respective time interval. No selection by outcome
or CPU, replacement, replay or crop. The future protected collector must
compare any separate actual scenario capture to the full witness's exact
sample identities and original plan; it may not treat proposed counts as
actual fresh telemetry. Raw evidence and the proposed private sample IDs
must not be public output.

The pure quiescence receipt has exact schema described in the code:
`schemaVersion:1,operation:pilot_queue_quiescence,versionId,
pausedWorkerVersion,observedAt,activationDigest,stopDigest,pauseDigest,
observationDigest`. A future fixed owner/witness adapter must independently
prove that observation and bind it to current resource/epoch, not manufacture
this shape from elapsed time or zero backlog. D1 projection fields are the
exact allowlisted `jobKeys`, not a broader export. The original seven-day
freshness guard is retained; no historical clock override.
