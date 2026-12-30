# PR review and approval handoff

Use feature branches targeting protected `main` (prefer `feature/`; existing
`tally/` branches are valid). This adapts the independently reviewed process in
[Niobium.Identity](https://github.com/niobium-nz/Niobium.Identity/blob/c5985d53e34e6ac17f299eca967d33b9e5dfacf0/docs/pr-approval-handoff.md)
to Tallyman's actual GitHub and Cloudflare delivery paths. The delivery
session remains responsible through verification, independent approval,
merge and any applicable release. This is repository policy, not a workflow,
permission grant or change to GitHub settings.

## Standing environment direction

The owner has authorized routine, legitimate isolated staging fixture work
without repeated individual permission and reviewed normal pre-launch
production release of the paused application. Preserve staged synthetic-only
data, separate credentials and ownership, Free allowance, actual independent
acceptance, and native protection. Production verification is read-only;
the normal reviewed release may perform its existing protected migrations
and deployment, not change business data for verification or start
collection. Revisit release policy before customer launch. Development runs
on Dot Cloud; the connected Mac is limited to authorized service configuration
through existing signed-in accounts, not development, and its unrelated
sessions are preserved.

The [roadmap #1](https://github.com/niobium-nz/tallyman/issues/1) and
[approved design](design/decisions.md) retain the sequence:
deployed Free/Access/recovery gate #11, bounded live calibration #12, launch
and first weekly scan #13, then history/export #14. Ordinary staging tests
and releases are credential-free with respect to DataForSEO; the dedicated
[Sandbox integration](design/operations.md#non-production-provider-integration)
is a separate protected manual operation, and only production can contact
the real provider under the later explicit gates. No approval in this
document authorizes provider spending, activation, a paid Cloudflare plan,
expanded access, changed budgets, recovery/hold mutation or additional
service. Keep existing previously approved choices; report a genuine new
owner-only action instead of asking again for routine permitted work.

## Before pushing: triggers and native protections

Inspect the actual proposed branch, changed paths and workflows before any
push or manual dispatch. Check the current branch and environment protection
through authorized native readback. On 31 December 2026 the native main
protection readback was: strict required checks `application-checks` and
`validate-design` from the GitHub Actions app, one required independent PR
approval with stale reviews dismissed, administrators enforced, no force
push or branch deletion. Native conversation-resolution enforcement was
false; **this documented process still requires actionable findings and all
review threads resolved**. The actual environments were exact custom
`main` rules for both: staging had no required environment reviewer;
production had one required environment reviewer and prevent-self-review
false. These observations are a dated baseline, not assumed future settings.
Do not change protections or reinterpret an unavailable/denied read as proof.

| Event | Expected behavior in the current workflow files |
| --- | --- |
| Feature branch push before opening a PR | No default Design checks or Release trigger. If a PR is already open, its synchronization starts the PR checks. |
| PR | [Design checks](../.github/workflows/design-checks.yml): `validate-design` and `application-checks`. Local workerd/SQLite, browser, contract, application, infrastructure, operations, gate and calibration regression tests plus build are checks, not a staging deployment. No protected cloud/provider credentials. |
| Protected `main` push | Design checks always. [Release](../.github/workflows/release.yml) starts only for the matched path changes. Changes confined to root `AGENTS.md`, root `README.md` and `docs/**` are outside these paths, so this documentation patch does not automatically start Release. Markdown under an included path, such as `src/**`, `migrations/**`, `public/**`, `tests/**` or `infra/environments/**`, may trigger Release; `scripts/**/*.md` is explicitly excluded from `scripts/**`. Always inspect actual path filters, including scripts, tests, source, migrations, manifests, package/config changes and selected workflow files. |
| Reviewed manual Release | No default automatic release for other paths. A separately reviewed exact current-main manual Release can be necessary to establish the final same-source #11 custody artifact after the source is settled. Review the intended effect, current hold, source and prerequisites first; never dispatch to bypass an earlier refusal. |
| Other operator workflows | Inspect each actual trigger, environment and purpose separately, including [infrastructure](../.github/workflows/infrastructure.yml), [health](../.github/workflows/health.yml), [Sandbox integration](../.github/workflows/provider-sandbox.yml), [calibration secret synchronization](../.github/workflows/calibration-secret.yml), and [deployed gate procedures](../scripts/gates/README.md). A PR or Release approval is not approval for these distinct operations. |

The ordinary Release path builds and seals exactly once, then deploys
staging and promotes the same tested bundle/assets to production only after
its separate configured environment reviewer allows it. Confirm the same
commit, Release run and attempt and immutable artifact/receipt lineage.
No staged workload/recovery/calibration or provider synchronization occurs in
ordinary Release. See [release contract](../scripts/release/README.md).
A production environment setting allowing the owner to review their own
deployment does **not** allow the PR author to self-approve a PR. Respect the
native first-upload confirmation refusal and the independent
[staging epoch hold](../scripts/gates/EPOCH-GUARD.md): ordinary Release cannot
run while an incompatible hold is delivered, regardless of PR approval.
Never bypass native confirmation, hold admission, actual artifact lineage,
required review, or a genuine platform denial.

## Exact-head review and formal approval

1. **Establish the comparison.** Before a branch push, check the intended
   effects and authorization. Record current canonical base SHA, merge base
   SHA, exact proposed head SHA, whole source tree SHA and tested integration
   merge tree (or document how it will be obtained from native PR CI).
   Inspect the complete diff and affected transitive context, not just a
   changed-file list. On initial assignment, read all repository
   documentation and exact issue acceptance criteria; refresh the relevant
   documentation and issue acceptance on resume. Preserve unrelated work
   and recoverable exact scoped source checkpoints (branch or approved
   private source backup); retain private evidence in authorized private
   storage, not public Git or CI output. Open/update a ready PR only
   for its reviewed scope; link the issue, relevant design requirements and
   concrete validation. Never use a direct main push or force merge.
2. **Independent review.** Require exhaustive independent CODE review and
   a distinct independent SECURITY review for every pushed head and changed
   integration comparison. Review the complete changes and affected callers,
   contracts, workflows, dependencies, permissions, data/tenant boundaries,
   credential handling, release and recovery safety as applicable. Record
   actual reviewer identity/role, exposed model and reasoning effort,
   exact base/merge base/head/tree and disposition/findings. If model or
   effort is not exposed, write `unknown`; never claim unverified backend
   routing. Native automated review is supplementary, not replacement.
   Collect independent review receipts, actionable findings, review
   submissions, inline threads and conversation comments. Correct findings,
   resolve all threads, and repeat reviews and appropriate tests whenever the
   head or tested integration comparison changes.
3. **Native CI and eligible reviewer assignment.** Verify the exact PR
   source and tested merge tree, current main ancestry and successful
   required GitHub Actions `validate-design` and `application-checks` on
   the current comparison. Local tests and candidate source receipts are
   additional evidence, not a substitute for native results. Request a
   reviewer different from the authenticated author and verify assignment:
   use `5he11` as the first candidate for a PR authored by `niobium-nz`,
   otherwise `niobium-nz` as the first candidate. These are candidates,
   not assumed roles. Verify actual current independent eligibility in
   Tallyman using allowed native evidence and normal review permissions.
   As the normal initial self-role check, the candidate approver verifies its
   own authenticated GitHub identity and reads the exact Tallyman repository
   metadata under that same authorized identity. The current self-permissions
   response must explicitly show `permissions.push === true` or
   `permissions.admin === true`, with the author remaining distinct. This is
   a current self-role witness, not proof of an accepted approval. Assignment,
   a previous review or another account's permissions are not substitutes.
   If that initial self-role read is denied, absent, ambiguous or lacks the
   required permission, stop and retain the hold; do not retry through another
   account or a collaborator-admin lookup. Never use this check as an
   alternative route after another eligibility lookup has been denied.
   The separate native approval must still be bound to the exact current head
   and independently accepted by the protected branch's decision.
4. **Separate approver.** If valid formal approval is missing, explicitly
   start a separate `pr_approver` agent/session (a suitable delegated Dot or
   Arch may act only if genuinely independent and eligible). Supply the PR
   URL, exact author and candidate reviewer, base/merge base/head/source and
   tested merge trees, complete diff and affected context, required native
   CI links, independent CODE and SECURITY receipts including actual
   exposed model/effort or unknown, relevant design and trigger scope,
   outstanding findings and any restrictions. The approver independently
   inspects the evidence and verifies its current authorized GitHub identity,
   actual Tallyman role eligibility and author separation; submit a genuine
   native `APPROVE` only if complete, or `REQUEST_CHANGES` for findings,
   bound to the exact head commit. The delivery session verifies the recorded
   reviewer, review decision, submitted commit SHA and accepted branch gate.
   A reviewer assignment, comment, review receipt, prior approval or
   same-author account cannot satisfy the branch gate. If an eligibility
   lookup is denied, do not repeat the denied lookup or route around it
   through another identity/tool. Use only independently established current
   eligibility and normal permitted native review; if unavailable, keep
   the PR open and request the smallest specific owner handoff for a
   genuine eligible independent current-head approval. Do not claim
   approval before the actual accepted branch decision.
5. **Recheck and merge.** Confirm exact current base, merge base, head,
   whole source tree and proposed integration tree again. Inspect the
   successful trusted current-comparison required checks, resolved review
   threads/findings, genuine native current-head approval by a distinct
   eligible reviewer and branch protection decision accepting it. Stop on
   changed head/base/comparison, stale or dismissed review, unknown role,
   missing or changed checks, or unresolved findings. Repeat independent
   reviews and native verification for the new comparison. Merge normally
   through GitHub with the expected head SHA and an authorized connection;
   no direct main update, admin bypass, override or same-author approval.
6. **Postmerge responsibility.** Verify the actual merge commit/tree and
   exact expected integration. Inspect the main Design checks and determine
   whether the exact changed paths trigger Release. If they do, monitor
   actual terminal build, staging and production jobs separately; check
   same-run/attempt artifact and receipt identities, pause/ownership and
   private read-only smoke outcome. Any required production environment
   decision remains a separate native gate. If no Release was triggered,
   report that explicitly; when a final reviewed current-main source Release
   is genuinely required, follow the normal manual release process and
   current hold. Do not report a successful release from a queued,
   missing, skipped, failed or superseded job. Investigate a failed or
   ambiguous release without blind retry, keeping safeguards and private
   evidence intact and using a reviewed fix. A successful Release is not
   deployed #11 workload/CPU/recovery acceptance or #12/#13 activation.
   Close an issue only when its actual acceptance criteria are established;
   link the supporting evidence, using an authorized private reference where
   necessary. Source completion, passing CI or a successful release alone
   does not establish any additional acceptance criterion.

No default reviewer account, delegated authority or local success can replace
normal current-head native branch approval. No instruction here changes
settings, grants access or authorizes paid calls, activation, new credentials,
or interference with another environment. If the exact documented handoff
cannot complete, record the concrete blocker and keep the PR open.
