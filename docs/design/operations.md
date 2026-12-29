# Infrastructure, delivery, and operations

Status: proposed design for review. No Cloudflare resources, provider requests, production secrets, or deployment workflows have been activated by this design package. The repository's design validation workflow checks documents and contracts only. Runtime scripts and deployment automation described below are implementation requirements.

Read this with [the architecture](architecture.md), [detailed design](detailed-design.md), [cost model](cost-model.md), and [implementation plan](implementation-plan.md). Limits and product behavior were checked against official documentation on 2026-12-29; recheck them before provisioning.

## Resource ownership and environments

Use one Cloudflare account and preferably an existing domain managed by that account. A new domain is optional: current Worker-level Access can protect a service hostname as well, provided every route and asset is verified. If that option is selected, explicitly retain and protect its `workers.dev` hostname instead of applying the custom-domain-only disablement below. Keep the Workers account on Free. Enabling a paid plan, larger runners, paid map tiles, or extra storage is a separate owner decision.

| Environment | Resources and data | Ranking provider | Access and purpose |
|---|---|---|---|
| Local | Local Worker runtime, local SQLite-compatible D1, synthetic queue events | Fixture adapter; outbound provider calls blocked | Development identity only on loopback; deterministic tests |
| Staging | Separate Worker, D1, queue, Access application, and hostname | Fixture adapter; no DataForSEO credentials | Allowlisted maintainers; release smoke tests and CPU measurements |
| Production | Separate Worker, D1, queue, Access application, and hostname | DataForSEO Live, initially disabled | Allowlisted users; read-only dashboard |

Use deterministic resource names such as `tallyman-staging` and `tallyman-production`. Bind each environment to its own database and queue IDs; CI must reject cross-environment bindings. Staging has no automatic weekly schedule and does not copy production history. Synthetic dispatch exercises the same queue consumer and accounting paths with a fixture transport.

Each environment has one Worker deployment containing the application, static assets, HTTP API, scheduled handler, and queue consumer. D1 is the source of truth; queue messages are delivery hints carrying job IDs. Production uses one `*/15 * * * *` Cron Trigger. The scheduled handler examines a bounded amount of work, dispatches at most 25 jobs per tick, and repairs delivery gaps from the D1 ledger. The queue consumer has batch size one and maximum concurrency two. These values limit peak load; they do not override Free CPU limits.

Name one service owner and one backup maintainer in a private operations record. The owner holds Cloudflare and provider billing responsibility, approves configuration and spend changes, receives failures, and performs restoration. GitHub source remains public; customer history, identities, provider credentials, and operational exports remain private.

## Infrastructure as code and initial setup

Use the current Cloudflare CLI (`cf`) for this new project, pinned with the runtime dependencies and lockfile. Commit `cloudflare.config.ts`, SQL migrations, environment schemas, and bootstrap/inspection scripts when implementation starts. Do not introduce Terraform state or a second deployment platform for this small resource set. Revisit that choice only if shared infrastructure or organization policy requires it.

The bootstrap script contract is deliberately narrow:

1. Read an explicit account ID, zone ID, environment name, and hostname. Show an inventory/diff before applying changes. Never choose the first account returned by an API.
2. Discover the expected Worker, D1 database, queue, custom domain, Access application, and policy. Create missing resources; validate existing ones. Refuse conflicting IDs, unexpected owners, or a staging binding to production.
3. Write non-secret resource identifiers to a reviewed environment manifest. Resource IDs are not credentials. Keep private user allowlists outside the public repository; retain policy IDs and expected policy shape in the manifest.
4. Apply the baseline schema and fixture seed to staging first. Configure Access before exposing application data. Disable `workers.dev` and public version-preview URLs in both environments.
5. Provision production with `SCANS_ENABLED=false`. Use fixture data or an empty database until authentication, deployment rollback, restore, and CPU checks pass.
6. Read the resources back and produce a redacted reconciliation report. Re-running bootstrap must produce no resource changes unless its desired configuration changed. Deletion is a separate, explicit operation; it is never reconciliation's default.

Use a short-lived, human-controlled bootstrap credential for Access, domain, and resource creation. Routine deploy credentials do not need permission to alter Access membership or account billing. Where Cloudflare permissions cannot be restricted to an individual resource, scope to the selected account and document that residual access. Do not claim resource-level isolation that the token model cannot enforce.

One-time account setup may require the Cloudflare dashboard, including Zero Trust Free enrollment and a billing profile/payment method. Record those steps and verify the resulting plan remains Free. After bootstrap, routine releases should need only GitHub Actions and the committed configuration. The pipeline detects drift in names, bindings, hostname, queue parameters, and authentication policy shape and fails for review rather than silently resetting unexpected infrastructure.

## Authentication and secrets

Create an Access application covering the entire staging or production hostname, including API and static paths. Use explicit email or identity-provider membership, with a short session appropriate to this internal application. Avoid wildcard domain membership unless all members should see every tracked business. There are no per-customer tenants in the first release.

The Worker validates `Cf-Access-Jwt-Assertion` using a maintained JWT library, a fixed issuer, the environment's audience, signature, expiry, and not-before claims. Cache public signing keys with rotation handling. Do not trust an email header alone. Current Cloudflare documentation says `ctx.access` is not propagated through the internal Static Assets router, so it is not the authentication mechanism for this architecture. Ensure the pinned configuration runs the Worker before protected asset handling and verify all routes after deployment. Unknown API paths return JSON 404 rather than the SPA entry page.

| Value | Storage and access |
|---|---|
| DataForSEO API login/password | Production Worker secret bindings only; never staging, frontend, GitHub build artifacts, or logs |
| Cloudflare routine deploy token | Separate GitHub environment secret per environment; only trusted deployment jobs can read it |
| Bootstrap/Access administration credential | Owner's secret manager or short-lived authenticated CLI session; outside routine CI |
| Access service-token credentials | GitHub environment secret for narrow read-only smoke/health checks, if enabled; never in browser code |
| Account/database/queue IDs, Access issuer and audience, hostname | Non-secret reviewed environment manifest |
| Independent backup encryption credentials | Owner-controlled secret manager; separate from the public repo and from the backup copy |

API responses use `Cache-Control: private, no-store`; do not put authenticated rankings in public CDN caches. Logs omit authorization headers, JWTs, cookies, raw provider responses, business names, keywords, coordinates, and user email addresses. Production API responses must not include secrets or internal provider diagnostics. Authentication failure is a denial, including signing-key retrieval failure.

## CI and deployment design

The initial repository is documentation and executable design contracts. Its current checks must not acquire cloud credentials or deploy. Implement runtime CI/CD only after the application and bootstrap tooling exist.

| Trigger | Required work | Credential boundary |
|---|---|---|
| Pull request | Formatting, lint, type checks, contract checks, unit tests, local D1 migrations and queries, queue failure scenarios, synthetic browser tests, production build | No cloud/provider secrets; `contents: read` only |
| Documentation-only change on `main` | Design validation and links | No deployment |
| Application/config/migration change on trusted `main` | Repeat checks; build one release artifact; deploy and test isolated staging | Staging environment credential only after trusted checkout |
| Production promotion | Approve the exact tested commit/artifact; apply compatible migrations; deploy; run private smoke checks | Protected production environment; main branch only |
| Optional scheduled health check | Read an authenticated health summary; fail the run on stale/failed collection | Dedicated read-only Access service token; no provider credential |

Pin external Actions to full commit SHAs, the Node LTS version, package-manager version, `cf` version, and all dependencies through the lockfile. Use standard GitHub-hosted Linux runners. Standard runners for public repositories are free, but larger runners are billed and account storage policies still require checking. Keep build artifacts small, retain them for a short configured period, and do not use Actions artifacts as database backups.

Never run untrusted pull-request code with deployment secrets. Do not use `pull_request_target` to check out and execute a contributor branch. Limit `GITHUB_TOKEN` permissions and disable persisted checkout credentials where unnecessary. Dependency updates arrive as grouped monthly pull requests, with urgent security fixes handled promptly; avoid routine daily dependency churn.

Use one production deployment concurrency group with `cancel-in-progress: false`. A release already applying a migration must finish or fail coherently. Before promotion, confirm the artifact's commit SHA, manifest, build digest, and staging result; never accept an artifact from a fork or unrelated workflow run. Build once, then promote the same application bundle and assets with environment-specific bindings applied at deployment. Do not rebuild the JavaScript after staging approval.

A protected GitHub `production` environment provides the release gate. Restrict it to `main` and an authorized reviewer. Public repositories can use environment protections on Free; verify actual repository settings before relying on them. If only one maintainer exists, do not enable a self-review prohibition that prevents all releases. Record the chosen release policy explicitly. The present request to push the design directly to `main` does not activate future production promotion.

A production release proceeds in this order:

1. Set the D1 operational pause, wait for active provider requests to settle, and record outstanding `request_started`/unknown jobs. Retain the previous Worker version ID and a pre-migration D1 Time Travel bookmark in the private release record.
2. Apply additive migrations compatible with both the old and new Worker. Test each migration from an empty database and the prior production schema in CI; rehearse with synthetic data at expected scale.
3. Deploy the tested bundle and immutable assets. Keep old hashed asset references available through their deployment's rollback window.
4. Check anonymous denial, authenticated health, a synthetic or existing read-only dashboard query, asset loading, schema version, and environment binding IDs. Do not start a paid search as a smoke test.
5. Resume collection only if it was enabled before the release and checks pass. Publish a deployment record containing commit, Worker version, schema version, result, and rollback target, without private data.

Schema changes follow expand/migrate/contract. Deploy new nullable fields/tables first, migrate data in bounded batches, then update readers/writers. Remove old fields only in a later reviewed release after the old code rollback window ends. A code rollback does not roll back D1, queue messages, Access policy, or provider charges. Never put destructive down-migrations in automatic failure handling.

## Monitoring and service targets

Treat this as an internal weekly reporting service, with no contractual availability SLA. Targets are acceptance criteria for the pilot, not guarantees supplied by a free plan:

- Admit an eligible weekly scan within 30 minutes of its configured local time. Finish the initial 245-job scan within six hours under normal provider availability.
- Show last complete scan, current run state, missing/error/unknown points, and data freshness in the dashboard. Incomplete collection is visible and never scored as poor ranking.
- Aim for dashboard API p95 under one second at pilot load; measure actual authenticated performance and cold starts. Validate CPU in the Cloudflare environment, including authentication, JSON parsing, and queue handlers. Local timing is insufficient to prove the Free 10 ms CPU budget.
- For a known application regression, target service restoration within four business hours after the owner begins response. There is no unattended 24-hour on-call promise.

Use Cloudflare's built-in metrics and bounded structured logs initially. Log correlation IDs, job/run IDs, outcome codes, duration, attempt count, and aggregate counts. D1 stores durable run summaries, spend reservations, provider task IDs when known, last dispatcher heartbeat, and the latest successful scan. Set query-string redaction and keep log payloads bounded. Workers Logs Free currently includes 0.5 GB/day and seven-day retention; all applications share account allowances.

Alert conditions are: no dispatcher heartbeat for one hour; scan unfinished after six hours; scan not complete by the next day; any unknown provider outcome; repeated CPU-limit errors; unexpected authentication failures; database storage above the operational warning threshold in the cost model; and a spend reservation approaching its configured cap. The queue's Free retention is only 24 hours, so durable recovery must inspect D1 rather than infer completion from an empty queue.

An optional daily GitHub Actions health job can make a narrow authenticated read and use normal workflow failure notifications. Keep responses and logs generic because the repository is public. Configure the owner to receive workflow failures. GitHub scheduled workflows can be delayed or disabled after inactivity; this is a supplementary check, not the sole control. If no scheduled monitor is enabled, the owner must review the private dashboard after each weekly scan and accept that detection is manual. No notification delivery channel is provisioned by this design.

## Backups, retention, and restoration

D1 Time Travel is always on and supports minute-level restoration within the preceding seven days on Free, with no extra backup charge. It provides convenient recovery from a recent bad migration or accidental update. It is not an independent copy, does not restore a deleted Cloudflare account, and does not replace long-term retention requirements.

Keep an optional independent encrypted export after each completed weekly scan in an existing owner-controlled private storage location. Define its access, retention, and any fees before enabling it. Do not assume R2 is necessary or automatically free; avoiding another live service is the baseline choice. Never upload SQL exports, scan CSVs, encryption keys, or user allowlists to this public repository or public workflow artifacts.

For recent corruption detected within seven days, the intended data-loss window is the period between a chosen good restore point and the incident, potentially about one minute if the incident is known precisely. Actual loss can be larger when corruption is detected late. For loss of the account/database, the baseline without an independent export has no guaranteed recovery point. Weekly independent exports improve that scenario to a target of at most one weekly scan of lost data. Restore time depends on account access and recreation and must be tested, not assumed.

A restore procedure must prevent duplicate provider spend:

1. Set the environment hard stop to `SCANS_ENABLED=false`, pause queue consumption/dispatch, and stop write maintenance. Export the current database privately if possible and preserve recent provider activity evidence.
2. Select and record a good Time Travel bookmark, or restore an independent export into a new isolated database. Time Travel restoration overwrites the existing database in place; the owner explicitly chooses that action.
3. Validate schema version, row counts, foreign-key checks, completed-scan samples, budget records, and configuration. Use compatible application code.
4. Reconcile restored jobs against provider task history and the preserved incident record. Old queue messages may refer to newer, already charged attempts that the restored database no longer remembers. Treat those outcomes as unknown; do not replay them. Keep a recovery barrier for all affected schedule slots before restoring consumer access.
5. Bind the verified database, confirm private read-only dashboard behavior, and resume only future eligible scans. Retain the incident and reconciliation record privately.

Follow the retention policy in the detailed design. Purge in bounded indexed batches and keep configuration/accounting information needed to explain retained history. Before deleting data, show the affected date range and count. Backups expire on their own retention schedule and may retain deleted records until then. Confirm provider collection, historical retention, and display terms before live use; technical storage capacity does not establish those rights.

## Incident playbook and maintenance

| Situation | Owner response |
|---|---|
| Provider timeout or unknown paid outcome | Pause affected work; inspect stored task ID/provider activity; reconcile if evidence exists. Never automatically submit another paid request for that job. Preserve unknown status if evidence is insufficient. |
| Missing/expired queue message | Dispatcher re-enqueues only a job whose durable state permits delivery. Duplicate delivery must not create another paid attempt. Jobs past the collection window become visible missed/partial outcomes. |
| CPU or free-quota failure | Pause collection; inspect measured hot path, job sizing, and account-wide use. Simplify or reduce workload before considering a paid plan. Do not silently upgrade or drop results. |
| Bad release | Keep scans paused; roll back Worker version if schema-compatible; run private smoke checks. Restore D1 only with the separate restore procedure. |
| DataForSEO credential rotation | Pause scans, replace only production Worker secrets, confirm credential availability without a billable search, then resume under the existing budget. |
| Dashboard access failure | Check Access policy, issuer/audience, key rotation, domain routing, and token expiry. Keep authentication enforced during repair. |
| Cost anomaly | Set hard stop, inspect durable reservations and provider ledger, revoke provider credentials if necessary. Budget alerts alone do not stop charges. |
| Retirement | Disable scheduling and consumers; export retained data if required; remove only the recorded dedicated resources; revoke tokens and remove Access/DNS entries. Provider prepayment and domain registration are separate. |

After each pilot scan, review completion, unknown jobs, actual provider charges, CPU, and database writes. Once stable, spend about 15 minutes monthly reviewing usage, grouped dependency updates, token expiry, and drift. Quarterly, rehearse restoration in isolation and confirm both maintainers can access the runbook. Recheck provider pricing and Cloudflare limits before increasing businesses, grid sizes, frequency, retention, or dashboard users.

## Official references

- [Cloudflare CLI for agents](https://developers.cloudflare.com/cf/agents/) and [Wrangler command reference mapping](https://developers.cloudflare.com/cf/wrangler/reference/).
- [Protect Workers with Access and Static Assets limitations](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) and [JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- [Worker rollback behavior](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) and [D1 import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/).
- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and [observability pricing](https://developers.cloudflare.com/observability/pricing/).
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [deployment environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments), and [secure use](https://docs.github.com/en/actions/reference/security/secure-use).
