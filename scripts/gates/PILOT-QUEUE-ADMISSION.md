# Read-only pilot Queue resume D1 predicate (source-only)

`buildPilotQueueResumeAdmission({prepared,now,until,cpuSnapshot,originalReleaseRaw,recordDigest})`
returns one fixed, bound SELECT and no authority to execute a Queue operation.
`verifyPilotQueueResumeAdmission(rows)` requires exactly one row with numeric
`admitted:1`; denial, missing schema, a failed query or malformed/absent rows
must stop. No caller/CLI/workflow or actual service use is introduced.

The selector invokes the existing canonical `prepareFixtureControl` builder,
reuses the exact same predicate and bind ordering as the existing atomic
activation/claim INSERT, and adds the stricter initial-pilot requirements:
the original passed staging release raw D1 record matches its independently
verified custody digest and exact release source/run/attempt/version; exact
245 canonical job identities, all untouched and unpaid; no unrelated active
scans/jobs, unknown jobs, recovery evidence/reservations/slots; and the
existing pause, phase, budget, CPU, prepared-audit and daily attempt guards.
No changes to the existing atomic activation or claim semantics. Null CPU
snapshot only proves absence of that D1 record, not measured zero or safe CPU.

A future fixed controller must independently verify the held epoch and
branded original custody, private durable phase predecessor and intent,
actual owner-reviewed current headroom/quiescence and no relevant Queue
backlog, exact Worker hard-off fixture/no provider/no Cron, current source,
owned Queue identity/configuration and explicit paused=true, before this
read-only predicate is used and again immediately before any separately
reviewed controlled one-time resume. Unknown backlog or any ambiguity
stops. The selector does not activate a fixture or prove those other facts,
and no authorization, deployment, provider request or evidence claim follows
from its local fictional tests.
