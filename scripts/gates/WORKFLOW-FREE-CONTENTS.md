# Workflow-free private Contents wrapper (source only)

This is a trusted in-process wrapper for the existing pinned Contents
adapter. It does not modify that adapter, existing proof source, protection,
or workflow. It has no CLI or live caller and does not authorize custody or
any actual private write.

`createWorkflowFreeEvidenceStore({token,fetcher,expectedIdentity})` returns
`requireAbsent(scope,name)`, `get(scope,name,receipt)` and guarded
`put(scope,name,bytes)`. An existing store can be supplied in-process for
trusted composition or fictional fixtures; the normal path instantiates
the existing exact pinned adapter. Use only the future reviewed fixed
resource-global scope and closed name mapping in the trusted controller.
No arbitrary operator paths, URLs or scripts. The wrapper does not change
the existing bounded path/size or create-only receipt schema.

Private Contents token writes to main can trigger repository automation.
Before a new create, independently verify the exact private owner/repo
numeric identity and metadata, main commit and tree, then the complete
bounded recursive Git tree with no case-insensitive `.github/workflows`
path, symlink, submodule, unknown/special entry, truncated inventory,
case/prefix ambiguity or conflicting planned path. Recheck main immediately
before calling the existing exclusive create-only store. After the returned
receipt, verify exact commit metadata, exactly one parent matching the
pre-write main, changed tree and exact added regular file with the expected
Git blob SHA. All previous file paths/modes/types/hashes are unchanged;
only necessary ancestor tree hashes and exact new ancestor directories
may change. Validate workflow-free result tree and current main equals
the exact returned creation commit/tree. Independently read back the
actual file via the existing pinned store and compare original bytes; check
main again before returning the receipt. All metadata calls are fixed
canonical GitHub HTTPS GETs, no redirects, bounded at 1 MiB/10,000 tree
entries, private in memory, no tokens or IDs logged. No other write method
exists.

This proves the before/result main commit trees contain no workflows
for that exact attempted creation if the verified conditions hold. It does
not provide an atomic external lock: GitHub Contents create does not accept
a compare-and-swap main parent for a new file. Owner-only private audience,
no out-of-band concurrent mutation, no existing external app/webhook/Pages
or other automation that copies evidence, and shared serialized protected
execution remain independently verified prerequisites. An administrator can
change settings or repo state. Do not obtain broader settings permission
to try to infer those assurances from a tree. If an effect may have occurred
and postconditions/receipt fail, stop and independently inspect the exact
immutable path; the same in-process attempt is consumed and never retried.
No automatic overwrite, replacement, deletion, rollback or publication.
A fresh process cannot authorize replay of an unresolved durable intent;
the future controller must enforce its independent create-only slot claim.
