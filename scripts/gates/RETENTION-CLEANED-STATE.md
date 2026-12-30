# Final cleaned retention state (source-only)

The pre-operations terminal validator expects all 50 cancelled unpaid jobs
and 50 zero-measurement summaries. It must not be reused as the final
post-operations state: genuine retention deletes those rows, while retaining
the scan/config/keyword/grid/business tombstones and accounting. The isolated
new helper reconstructs and independently validates the canonical prepared
retention batch and retained exact terminal snapshot using the original
terminal validator, without implying the supplied snapshot is genuine.

Before any operations Cron effect a future reviewed controller must obtain
and retain the exact additional preservation result from
captureRetentionPreservation. This uses strict bounded read-only D1 SELECTs,
validates the current complete terminal snapshot against the retained one,
checks the exact source/CPU guard, snapshots all noncohort job and summary
rows (including prior paid work), permanent recovery evidence, recovery
slots and reservations, and independently repeats those reads. The fixed
noncohort SELECT includes per-array counts and LIMIT 1001, refusing more
than 1000 rows or 1 MiB aggregate output rather than treating truncation or
a missing response as zero. The read adapter must supply the complete native
success/result/results envelope, not the legacy query helper that defaults
missing results to an empty array. The controller must durably bind these
bytes to the actual protected successful predecessor; no local receipt or
synthetic historical baseline may substitute.

verifyRetentionCleaned reconstructs the canonical terminal snapshot again,
proves the entire target job/summary arrays empty (not merely a subset of
known IDs), exact retained target scan/config/keyword/grid/business rows,
fresh deadline audit evidence, original reservation ledger/holds/phase
caps and recovery records, and exact prior noncohort jobs and summaries and
paid/recovery evidence from the preserved snapshot. The five scans retain
25,000 micro-USD each, total 125,000; the two 25-row deletion invocation
groups belong to measured workload, not to a new accounting grouping. The
helper independently repeats the complete cleaned readback and exact
original/prior restoration source guard. Pause reason/time may change
during a real stop, and the operations CPU observation may legitimately
update but must still be target-matched and reviewed if present; neither
licenses changing other durable data. No restoration, reseeding, deletion,
provider use, live read, mutation or quiescence proof is performed here.

Future actual admission still needs retained custody, exact held epoch
claim/intent/result and target, native controller/phase predecessor success,
the full maintenance/operations/profile/stop lineage, actual telemetry
counts, owner's fresh headroom/quiescence and strict current Queue/Worker/
D1/Cron/recovery checks. This helper is an assertion of the supplied state
only, not a provenance brand or acceptance decision. If additional
unrelated old jobs/summaries were deleted, this fixed one-cohort acceptance
refuses; their removal is not attributed to these 50 unpaid synthetic jobs.

The separate [retained retention predecessor association](RETAINED-RETENTION-PREDECESSOR.md)
rechecks the actual retained pre-operations terminal and control receipt
shapes only. It does not establish the missing preservation/cleaned proof
or add a retention-specific restoration producer.
