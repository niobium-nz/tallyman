# Working in Tallyman

## Start, resume and hand off

1. Confirm the repository, selected execution environment, branch, target base,
   HEAD, whole Git tree and `git status --short`. Preserve unrelated work and
   avoid duplicate effort already active on the same issue or PR. Develop on
   the designated Dot Cloud environment, not the owner's connected Mac. The
   Mac may be used only for authorized service administration through its
   existing signed-in tools; preserve its sessions.
2. Read [roadmap #1](https://github.com/niobium-nz/tallyman/issues/1), the
   [approved decisions](docs/design/decisions.md),
   [architecture](docs/design/architecture.md),
   [implementation plan](docs/design/implementation-plan.md) and
   [operations design](docs/design/operations.md). On initial assignment,
   read all repository documentation and the exact issue acceptance criteria
   before selecting or starting work; when resuming, refresh the relevant
   documentation and current issue acceptance. Read the linked owning
   design/implementation sections for the issue, current callers, workflow
   triggers, security boundaries and regression tests before editing. Select
   the earliest ready P0 work; keep MVP gates ahead of post-launch scope.
3. Inspect the existing implementation and contracts before introducing a
   replacement. Prefer reuse and the smallest coherent change that satisfies
   the requirement; group related work rather than fragmenting it into
   unnecessary PRs. Record the behavior preserved, actual validation and
   remaining gaps. Keep documentation policy separate from native settings
   and from implementation/runtime evidence. Preserve recoverable exact
   scoped source checkpoints (including branch or approved private source
   backup) and retain private acceptance evidence in the appropriate
   authorized private storage. Close issues only once their actual acceptance
   criteria are established and linked to the supporting evidence; source,
   CI or release alone is not a substitute.

## Environment and design safety

- Preserve local, staging and production isolation and the private
  same-origin dashboard. Staging fixtures are synthetic and provider-free;
  external non-production provider integration uses only the separate
  protected [DataForSEO Sandbox](docs/design/operations.md#non-production-provider-integration).
  Paid live DataForSEO requests are production-only under the distinct
  calibration and launch gates. Do not enable collection, spend or broaden
  provider credentials merely because a coding ticket is ready.
- Keep the approved Free plan, exact Access boundary, permanent spending
  ledger, at-most-one paid intent, explicit unknown results, hard-off and
  D1 pause, recovery and [held epoch](scripts/gates/EPOCH-GUARD.md) rules.
  A synthetic/local success, release smoke or reviewed source is not actual
  deployed CPU/quota, workload, recovery, quiescence or launch acceptance.
- Keep credentials, private account and resource identifiers, Access
  identities, real ranking data, provider payloads and private evidence out
  of public Git, PRs, comments and CI output. Inspect scripts before running
  them. Use the [local checks](README.md), relevant owning tests, and
  `git diff --check`; state what really ran and what remains unavailable.
- Use [release promotion](scripts/release/README.md),
  [owner operations](scripts/ops/README.md) and [deployed gates](scripts/gates/README.md)
  for service work. Ordinary authorized staging fixture work and reviewed,
  pre-launch normal production releases do not need repeat owner decisions,
  but native protections, independent reviews, exact source/custody,
  explicit operational prerequisites and separate activation/spend gates
  still apply. Never bypass a refusal.

## PR review and delivery

Use a separate feature branch (prefer `feature/`; existing `tally/` branches
are valid) and the [PR approval handoff](docs/pr-approval-handoff.md).
Check workflow triggers, current protection and deployment authorization
**before pushing**. Never push directly to main, self-approve, fabricate
status, skip a present required review, or change protection or credentials
to get around a denial.

For every pushed head and changed integration comparison, require exhaustive
independent CODE review and a distinct SECURITY review covering the complete
diff, whole tree and affected context. Record exact base, merge base, head,
tested merge tree and each reviewer's actual exposed model and reasoning
effort; mark unavailable metadata unknown. Native automated reviews are
supplementary. Resolve all actionable findings and PR review threads.

Request a different eligible GitHub reviewer. If the author is `niobium-nz`,
`5he11` is the first candidate; otherwise `niobium-nz` is the first candidate.
Verify current independent eligibility, not merely account availability.
When a valid current-head approval is missing, start a separate
`pr_approver` agent/session for the actual independent native decision.
The delivery session owns verification, findings, exact-head merge and
postmerge terminal release monitoring; native branch and deployment approvals
remain separate.
