# Infrastructure, delivery, and operations

Status: approved baseline; implementation in progress. The owner has confirmed Free-plan eligibility, the selected business identity and settings, opening hours, provider terms, 13-month retention, and alert ownership. These decisions do not need to be requested again. No Cloudflare resources, provider requests, production secrets, or deployment workflows have been activated by this design package. The repository now has application CI, local runtime/browser checks and an explicit infrastructure workflow. See the README and linked issue evidence for implemented scripts; deployed gates and live activation remain pending.

Read this with [the architecture](architecture.md), [detailed design](detailed-design.md), [cost model](cost-model.md), and [implementation plan](implementation-plan.md). Limits and product behavior were checked against official documentation on 2026-12-29; recheck them before provisioning.

## Resource ownership and environments

Use the privately selected Cloudflare account and the existing `niobium.co.nz` zone. Production is `https://tallyman.niobium.co.nz`; the same Worker serves the frontend and the same-origin `/api/v1/*` API. The baseline does not need `api.tallyman.niobium.co.nz` or cross-origin API configuration. Use `https://staging.tallyman.niobium.co.nz` for the isolated staging environment. Keep the account identity, email address, account ID, and zone ID out of this public repository and public issues. Keep Workers on Free; eligibility is already confirmed. Enabling a paid plan, larger runners, paid map tiles, or extra storage remains a separate owner decision.

| Environment | Resources and data | Ranking provider | Access and purpose |
|---|---|---|---|
| Local | Local Worker runtime, local SQLite-compatible D1, synthetic queue events | Fixture adapter; outbound provider calls blocked | Development identity only on loopback; deterministic tests |
| Staging | Separate Worker, D1, queue, Access application, and `staging.tallyman.niobium.co.nz` | Fixture adapter; no DataForSEO credentials | The approved owner only; release smoke tests and CPU measurements |
| Production | Separate Worker, D1, queue, Access application, and `tallyman.niobium.co.nz` | DataForSEO Live, initially disabled | The approved owner only; read-only dashboard |

Use deterministic resource names such as `tallyman-staging` and `tallyman-production`. Bind each environment to its own database and queue IDs; CI must reject cross-environment bindings. Staging has no automatic weekly schedule and does not copy production history. Synthetic dispatch exercises the same queue consumer and accounting paths with a credential-free fixture transport exclusively for deterministic workload, fault and acceptance tests. The external non-production provider integration uses the separate Sandbox runner below; no staging Worker or ordinary CI gets credentials.

Each environment has one Worker deployment containing the application, static assets, HTTP API, scheduled handler, and queue consumer. D1 is the source of truth; queue messages are delivery hints carrying job IDs. Production uses `*/15 * * * *` for dispatch and a separate `45 * * * *` Cron Trigger for bounded hourly retention/alert evaluation. The operations invocation never admits or publishes jobs; separating these paths keeps their CPU work from accumulating in one invocation. Both remain absent until their deployed gates pass. The scheduled handler examines a bounded amount of work, dispatches at most 25 jobs per tick, and repairs delivery gaps from the D1 ledger. The queue consumer has batch size one and maximum concurrency two. These values limit peak load; they do not override Free CPU limits.

The confirmed service owner is also the alert recipient, billing owner, release reviewer, and recovery operator. Record that identity privately; a second maintainer is not a launch prerequisite. GitHub source remains public; customer history, identities, provider credentials, and operational exports remain private.

## Infrastructure as code and initial setup

Use the current Cloudflare CLI (`cf`) for this new project, pinned with the runtime dependencies and lockfile. Commit `cloudflare.config.ts`, SQL migrations, environment schemas, and bootstrap/inspection scripts when implementation starts. Do not introduce Terraform state or a second deployment platform for this small resource set. Revisit that choice only if shared infrastructure or organization policy requires it.

Custom Domain, DNS, TLS, and Access provisioning are part of the idempotent CI/CD desired state, including initial bootstrap. They are not manual dashboard steps left to the operator. The protected infrastructure job runs before application promotion and uses the pinned `cf` CLI or documented Cloudflare APIs where the CLI lacks a required operation.

1. Read `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`, and `CLOUDFLARE_API_TOKEN` from the selected protected GitHub environment, plus its committed environment name and hostname. Resolve only those supplied resources; never choose the first account or zone returned by an API. Show a redacted resource diff without logging private IDs or Access identities.
2. Discover the expected Worker, D1 database, queue, exact Custom Domain, Access application, and policy. Create missing resources and reconcile approved settings. Refuse conflicting origins, unexpected ownership, an existing incompatible DNS record, or a staging binding to production. Do not silently take a hostname away from another service.
3. Persist permitted non-secret resource identifiers and expected configuration in an environment manifest. Keep account ID, zone ID, credentials, and owner allowlist exclusively in protected environment configuration. The Access policy has exactly the single owner identity supplied privately in `TALLYMAN_ACCESS_EMAILS`.
4. Create or reconcile the Access application for the full hostname before serving private data. Bootstrap with an empty or denying Worker where necessary. Disable `workers.dev` and public version-preview URLs in both environments.
5. Attach each exact hostname through Workers Custom Domains. Cloudflare creates the managed DNS record pointing directly to the Worker and issues the hostname's TLS certificate. Do not create an arbitrary CNAME to `workers.dev`, a placeholder DNS record, or a competing manual record. An existing conflicting CNAME is a deployment conflict to report, not a record to overwrite automatically.
6. Wait for and verify Custom Domain attachment, managed DNS resolution, certificate readiness, HTTPS, and Access denial for an unauthenticated request. Verify the approved identity can reach frontend and API. A pending certificate delays promotion; authentication stays enforced. The staging hostname is a multi-level subdomain; Workers Custom Domains supplies its exact-hostname certificate without a separate Advanced Certificate Manager subscription.
7. Apply schema and fixture data to staging first. Provision production with `SCANS_ENABLED=false`, an empty database, and no provider credentials until the approved implementation gates require them. Authentication, restoration, rollback, and actual Free CPU behavior still need implementation validation.
8. Read resources back and produce a redacted reconciliation report. Re-running the same desired state makes no changes. Deletion and hostname reassignment are separate explicit operations. Routine runs reconcile changes authorized by committed configuration; unexpected ownership or destructive drift stops promotion for review.

The infrastructure job's token needs permissions to manage Worker deployment and Custom Domains, inspect the selected zone/DNS and certificate state, and create or update the Access application and policy. Scope permissions to the intended account and zone wherever supported. Use a separate protected infrastructure token if that allows narrower application-deploy permissions; otherwise document the combined release token's necessary scope. Routine plan verification needs `Billing Read`. No subscription mutation is part of infrastructure or release automation. Do not add Billing Write to the routine token. Do not claim resource-level isolation where Cloudflare's token model cannot enforce it.

Free-plan eligibility and the chosen account are confirmed. The [account review](account-capacity.md) is a historical snapshot. Initial Free Access enrollment is an owner-managed prerequisite because checkout may require additional recurring-charge terms. Bootstrap validates the subscription separately from the Access organization and still manages the application, policies, routing and resources. The pipeline verifies current plan and available capacity before applying infrastructure. Billing details were inaccessible with the current connector's read scopes; account usage and Observability provided the available evidence. Provisioning remains automated and no paid plan is enabled; confirmed choices are not recurring approval questions.

## Authentication and secrets

The infrastructure job creates or reconciles an Access application covering the entire staging or production hostname, including API and static paths. `TALLYMAN_ACCESS_EMAILS` contains exactly the privately supplied owner identity; reject an empty list, additional identities, or wildcard/domain-wide membership. Use a short session appropriate to this internal application. There are no per-customer tenants in the first release.

The Worker validates `Cf-Access-Jwt-Assertion` using a maintained JWT library, a fixed issuer, the environment's audience, signature, expiry, and not-before claims. Cache public signing keys with rotation handling. Do not trust an email header alone. Current Cloudflare documentation says `ctx.access` is not propagated through the internal Static Assets router, so it is not the authentication mechanism for this architecture. Ensure the pinned configuration runs the Worker before protected asset handling and verify all routes after deployment. Unknown API paths return JSON 404 rather than the SPA entry page.

| Value | Storage and access |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID` | Protected GitHub environment secrets; never public configuration, issues, or logs |
| `CLOUDFLARE_API_TOKEN` | Protected environment secret for trusted release/infrastructure jobs, with necessary account/zone-scoped permissions |
| `TALLYMAN_ACCESS_EMAILS` | Protected environment secret containing exactly the approved owner identity; used for Access reconciliation and exact-policy deployment verification |
| `DATAFORSEO_APIKEY_BASE64` | Owner-supplied Base64 `login:password` credential; a restricted trusted job synchronizes it to the production Worker only after the deployed checks pass and bounded calibration is ready |
| `DATAFORSEO_SANDBOX_APIKEY_BASE64` | Separately supplied dedicated integration credential, scoped to the protected `sandbox-integration` environment secret and trusted operator context only; never a Worker secret, repository fallback secret, ordinary CI or copy of the production credential |
| `ACCESS_SERVICE_TOKEN_ID`, `ACCESS_SERVICE_TOKEN_SECRET` | Protected credentials for the exact machine identity used by read-only release and health checks; never browser code. The ID is its client ID, not its resource UUID |
| Database/queue IDs, Access issuer and audience, hostname | Reviewed environment manifest, excluding private account and zone identifiers |

The provider secret-sync job runs only from the trusted release commit, after the production environment gate, and passes secrets directly to the Worker secret API. That protected environment may host the bounded development calibration before launch; the spending phase remains `development` and the weekly schedule remains absent until release. Disable shell tracing, mask values, and do not echo command arguments or raw responses. The build job never receives provider credentials. Do not place them in frontend variables, bundles, artifacts, caches, logs, staging, or fixtures. The supplied GitHub secret is reused without another credential request. The [calibration handoff](../../scripts/calibration/README.md) authorizes one synchronization while both collection stops remain active; activation separately rechecks the private evidence. A consumed calibration authorization cannot be reused for credential rotation.

API responses use `Cache-Control: private, no-store`; do not put authenticated rankings in public CDN caches. Logs omit authorization headers, JWTs, cookies, raw provider responses, business names, keywords, coordinates, and user email addresses. Production API responses must not include secrets or internal provider diagnostics. Authentication failure is a denial, including signing-key retrieval failure.


## Non-production provider integration

The [DataForSEO Sandbox contract](https://docs.dataforseo.com/v3/appendix/sandbox/) provides free dummy responses on the sandbox hostname, including Live-shaped API paths. The documented authentication uses ordinary API login/password credentials; there is no demonstrated sandbox-only credential scope. Do not attach credentials that may also authorize the paid service to the deployed staging Worker, its fixture gates, CI tests, pull requests or frontend.

Set up a dedicated `sandbox-integration` GitHub environment with an exact custom `main` branch rule and at least one required reviewer. An owner must separately supply a dedicated integration account credential only as that environment's `DATAFORSEO_SANDBOX_APIKEY_BASE64` secret (Base64 `login:password`). Do not copy the production credential into it, store this name as a repository/organization fallback, or add cloud deployment/account credentials. If isolated credentials cannot be supplied, leave the integration unrun. Sandbox access does not remove the need for these credential controls. Environment protection and current-main identity are checked before the credential-bearing step.

On a reviewed current main revision, manually dispatch [DataForSEO sandbox sample](../../.github/workflows/provider-sandbox.yml). It has no inputs, PR trigger, automatic release dependency, cloud deployment step, artifact upload, or dependency installation with credentials. The normal environment reviewer must approve the run. The command can also run in an isolated trusted operator context on reviewed code with the dedicated credential already privately injected:

```sh
node scripts/provider-sandbox.ts --environment local
```

The sandbox command rejects production mode, other provider credential/endpoint variables, and ordinary CI. It never reads the production credential. One fixed synthetic Maps task goes to `https://sandbox.dataforseo.com/v3/serp/google/maps/live/advanced` only, with redirects disabled, no automatic retry, the existing 1 MiB decoded body cap and 20-second deadline. Neither a caller-supplied URL nor a caller-supplied task is allowed. No customer query or identity is used. The sandbox adapter validates a generic [Maps Live Advanced sample envelope](https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/) with only the documented Maps item types; unexpected or missing reported cost fails closed, even if the service returns dummy pricing rather than real cost. Output is only a fixed sample-only pass/failure category. No response body, ranks, task IDs, credential or business data is logged or persisted; there is no scan reservation, paid request intent, D1 write or Queue message. A zero-cost sample indication is a reported field, not a billing attestation.

The ordinary local/CI fixture tests and deployed staging workload/fault/recovery tests remain offline and credential-free. Their deterministic results, including the 245-job gate, cannot be relabeled a successful sandbox integration. Sandbox dummy results are not measured geographic rankings or real production provider CPU/schema/calibration acceptance, and are never copied into the production or staging ranking ledger. Production alone uses `https://api.dataforseo.com/v3/serp/google/maps/live/advanced` under its unchanged paid-intent boundary and live calibration approval.

## CI and deployment design

The repository now has application CI and separate infrastructure, release and protected calibration workflows. Build and pull-request jobs receive no cloud or provider credentials. Deployment remains blocked until the recorded infrastructure prerequisites and ownership manifests are complete.

| Trigger | Required work | Credential boundary |
|---|---|---|
| Pull request | Formatting, lint, type checks, contract checks, unit tests, local D1 migrations and queries, queue failure scenarios, synthetic browser tests, production build | No cloud/provider secrets; `contents: read` only |
| Documentation-only change on `main` | Design validation and links | No deployment |
| Application/config/migration change on trusted `main` | Repeat checks; build one release artifact; verify provisioned staging ownership; deploy and test staging, including the declared Custom Domain | Staging environment secrets only after trusted checkout |
| Production promotion | Approve the exact tested commit/artifact; verify provisioned production ownership; apply compatible migrations; deploy; run private smoke checks; leave collection paused | Protected production environment; main branch only; no provider credential synchronization |
| Calibration secret synchronization | Verify the exact successful source release and scope-bound private authorization; claim one attempt; synchronize the existing secret; verify the new paused Worker version | Protected production environment and shared serialization; no collection, Cron, private proof uploads or provider requests |
| Scheduled health check | Read an authenticated health summary daily; fail the run on stale/failed collection | Dedicated read-only Access service token; no provider credential |

Pin external Actions to full commit SHAs, the Node LTS version, package-manager version, `cf` version, and all dependencies through the lockfile. Use standard GitHub-hosted Linux runners. Standard runners for public repositories are free, but larger runners are billed and account storage policies still require checking. Keep build artifacts small, retain them for a short configured period, and do not use Actions artifacts as database backups.

Never run untrusted pull-request code with deployment secrets. Do not use `pull_request_target` to check out and execute a contributor branch. Limit `GITHUB_TOKEN` permissions and disable persisted checkout credentials where unnecessary. Dependency updates arrive as grouped monthly pull requests, with urgent security fixes handled promptly; avoid routine daily dependency churn.

Use one production deployment concurrency group with `cancel-in-progress: false`. A release already applying a migration must finish or fail coherently. Before promotion, confirm the artifact's commit SHA, manifest, build digest, and staging result; never accept an artifact from a fork or unrelated workflow run. Build once, then promote the same application bundle and assets with environment-specific bindings applied at deployment. Do not rebuild the JavaScript after staging approval.

A protected GitHub `production` environment provides the release gate. Restrict it to `main` and an authorized reviewer. Public repositories can use environment protections on Free; verify actual repository settings before relying on them. If only one maintainer exists, do not enable a self-review prohibition that prevents all releases. Record the chosen release policy explicitly. The present request to push the design directly to `main` does not activate future production promotion.

A production release proceeds in this order:

1. Reconcile approved infrastructure and verify managed DNS, TLS, and the singleton Access policy. Set the D1 operational pause, wait for active provider requests to settle, and record outstanding `request_started`/unknown jobs. Retain the previous Worker version ID and a pre-migration D1 Time Travel bookmark in the private release record.
2. Apply additive migrations compatible with both the old and new Worker. Test each migration from an empty database and the prior production schema in CI; rehearse with synthetic data at expected scale.
3. Deploy the tested bundle and immutable assets, preserving existing production secret binding names. Keep old hashed asset references available through their deployment's rollback window. Provider synchronization is a separate protected calibration/operations action.
4. Check anonymous denial, authenticated health, MVP business/keyword/scan selectors and current/latest-complete grid reads, quality and stale indicators, asset loading, schema version, and environment binding IDs. Before/after comparisons, trends, and CSV export follow after MVP; their approved contracts are not prerequisites for this release smoke test. Do not start a paid search as a smoke test.
5. Leave collection paused with its hard switch off. Resume only through the separate approved calibration/launch/operations process. Keep Worker version and rollback details in the private D1 release record; public receipts contain source digests, schema version, result and pause/smoke status only.

Schema changes follow expand/migrate/contract. Deploy new nullable fields/tables first, migrate data in bounded batches, then update readers/writers. Remove old fields only in a later reviewed release after the old code rollback window ends. A code rollback does not roll back D1, queue messages, Access policy, or provider charges. Never put destructive down-migrations in automatic failure handling.

## Monitoring and service targets

Treat this as an internal weekly reporting service, with no contractual availability SLA. The following targets guide operations; HTTP latency is diagnostic, not a release gate:

- Admit an eligible weekly scan within 30 minutes of its configured local time. Finish the initial 245-job scan within six hours under normal provider availability.
- Show last complete scan, current run state, missing/error/unknown points, and data freshness in the dashboard. Incomplete collection is visible and never scored as poor ranking.
- Use dashboard HTTP p95 of five seconds as a soft diagnostic target at pilot load, including authenticated requests and cold starts. Missing that target is not a release blocker, and no stricter p95/p99 latency or CPU sub-budget is imposed. Separately, the platform's Free 10 ms CPU ceiling remains a hard limit: validate actual Cloudflare behavior for authentication, JSON parsing, and queue handlers. Local timing cannot establish that the application fits Free; this runtime validation remains an implementation gate.
- For a known application regression, target service restoration within four business hours after the owner begins response. There is no unattended 24-hour on-call promise.

Use Cloudflare's built-in metrics and bounded structured logs initially. Log correlation IDs, job/run IDs, outcome codes, duration, attempt count, and aggregate counts. D1 stores durable run summaries, spend reservations, provider task IDs when known, last dispatcher heartbeat, and the latest successful scan. Set query-string redaction and keep log payloads bounded. Workers Logs Free currently includes 0.5 GB/day and seven-day retention; all applications share account allowances.

Scheduled handlers emit one bounded `tallyman_scheduled_workload` completion record with fixed branch/status values and actual recovery, deadline, publication and retention counts. It contains no business, account, keyword or claim identifiers. Early expiry or recovery lock is explicit; an unexpected exception propagates without a successful completion record. These counters describe completed work, not every D1 read/write or platform billing operation. Correlate them with the real Cloudflare invocation and version when assembling private workload evidence; a missing record or an idle tick cannot establish a maximum-work sample. Keep failed invocations in the CPU capture even when no completion record exists.

Staging fixture consumers emit `tallyman_queue_workload` with bounded synthetic job/publication/delivery/attempt correlations and actual acknowledgement or provider outcomes. The lost-hint probe uses append-only arm/drop/post-ack records and one ordinary later publication; original and unattributed legacy messages cannot start paid work for the armed job. Production does not emit this fixture evidence or create the fault. Keep the records private, retain unsuccessful invocations, and use the [gate runbook](../../scripts/gates/README.md#remaining-lost-hint-probe) for version-preserving closure, fresh quiescence review, bounded private fact capture and independent workload verification. The closed capture and local tests do not establish the deployed Free gate.

Alert conditions are: no dispatcher heartbeat for one hour; scan unfinished after six hours; scan not complete by the next day; any unknown provider outcome; repeated CPU-limit errors; unexpected authentication failures; database storage above the operational warning threshold in the cost model; and a spend reservation approaching its configured cap. The queue's Free retention is only 24 hours, so durable recovery must inspect D1 rather than infer completion from an empty queue.

The MVP includes a daily GitHub Actions health job making a narrow authenticated read and using normal workflow failure notifications. Keep responses and logs generic because the repository is public. Configure the already confirmed alert owner to receive workflow failures; keep that identity private. GitHub scheduled workflows can be delayed or disabled after inactivity, so the owner also reviews the private dashboard after each weekly scan. Verify failure-notification delivery during implementation. No notification workflow or delivery channel is provisioned by this design document.

## Backups, retention, and restoration

D1 Time Travel is always on and supports minute-level restoration within the preceding seven days on Free, with no extra backup charge. It provides convenient recovery from a recent bad migration or accidental update. It is not an independent copy, does not restore a deleted Cloudflare account, and does not replace long-term retention requirements.

The approved baseline requires no independent backup service or recurring export. Use D1 Time Travel and the confirmed 13-month result retention; do not add R2 or off-platform storage as a launch prerequisite. If an independent copy is requested later, design its encryption, access, retention, and cost separately. Never upload SQL exports, scan CSVs, encryption keys, or the owner allowlist to this public repository or public workflow artifacts.

For recent corruption detected within seven days, the intended data-loss window is the period between a chosen good restore point and the incident, potentially about one minute if the incident is known precisely. Actual loss can be larger when corruption is detected late. For loss of the account/database, the baseline without an independent export has no guaranteed recovery point. That limitation is part of the selected no-independent-backup baseline. Restore time depends on account access and recreation and must be tested, not assumed.

A restore procedure must prevent duplicate provider spend:

1. Set the environment hard stop to `SCANS_ENABLED=false`, pause queue consumption/dispatch, and stop write maintenance. Export the current database privately if possible and preserve recent provider activity evidence.
2. Select and record a good Time Travel bookmark. A separately retained incident export can support isolated investigation or recovery, but an independent backup is not assumed. Time Travel restoration overwrites the existing database in place; the owner explicitly chooses that action.
3. Validate schema version, row counts, foreign-key checks, completed-scan samples, budget records, and configuration. Use compatible application code.
4. Reconcile restored jobs against provider task history and the preserved incident record. Old queue messages may refer to newer, already charged attempts that the restored database no longer remembers. Treat those outcomes as unknown; do not replay them. Keep a recovery barrier for all affected schedule slots before restoring consumer access.
5. Bind the verified database, confirm private read-only dashboard behavior, and resume only future eligible scans. Retain the incident and reconciliation record privately.

### Practical staging recovery rehearsal

The owner clarified [#10](https://github.com/niobium-nz/tallyman/issues/10)
and [#11](https://github.com/niobium-nz/tallyman/issues/11) on 2 January 2027:
use a simple bounded isolated test on the connected worker, with a disposable
synthetic database, actual retained checkpoint and local earlier-state restore,
the real application recovery barrier and newer synthetic Queue message
re-delivery. Confirm no duplicate paid intent, preserved reservations, evidence
and slot blocks, restored integrity, both controls stopped, and no external
provider credentials/calls. The local process owns only its private test files;
observe its resource use without pausing other agents or requiring host-wide
idleness. A local test can qualify the application recovery behavior without
proving actual Cloudflare D1 Time Travel service behavior.

For any separately permitted real staging exercise, confirm the exact owned
target and relevant stopped controls, bounded drain/quiet observation, no
known pressure/anomaly and synthetic provider-disabled operation; honestly
record unavailable telemetry. Absolute account-wide quiet, ingestion-finality
or a new elaborate controller/custody proof is not a prerequisite for the
isolated rehearsal. Retain existing actual staged workload, CPU, access and
budget gates. This is not permission for a native refused operation or an
actual production restore. The strict production incident runbook (including
established earlier invocation completion under the external lock before
in-place restore) and downstream paid calibration remain unchanged.

Apply the confirmed 13-month result-retention policy in the detailed design. Purge in bounded indexed batches and keep configuration/accounting information needed to explain retained history. Before deleting data, show the affected date range and count. D1 recovery history expires on its seven-day window and may retain deleted records until then. Provider collection, historical retention, and display terms have been confirmed for this baseline; request a new review only if those terms or the intended use materially change.

## Incident playbook and maintenance

| Situation | Owner response |
|---|---|
| Provider timeout or unknown paid outcome | Pause affected work; inspect stored task ID/provider activity; reconcile if evidence exists. Never automatically submit another paid request for that job. Preserve unknown status if evidence is insufficient. |
| Missing/expired queue message | Dispatcher re-enqueues only a job whose durable state permits delivery. Duplicate delivery must not create another paid attempt. Jobs past the collection window become visible missed/partial outcomes. |
| CPU or free-quota failure | Pause collection; inspect measured hot path, job sizing, and account-wide use. Simplify or reduce workload before considering a paid plan. Do not silently upgrade or drop results. |
| Bad release | Keep scans paused; roll back Worker version if schema-compatible; run private smoke checks. Restore D1 only with the separate restore procedure. |
| DataForSEO credential rotation | Pause scans, update the protected production secret, and use a separately reviewed rotation procedure bound to the current Worker version. Confirm credential availability without a billable search, then resume under the existing budget. The one-shot calibration job cannot rotate credentials after its authorization has been consumed; a general rotation command remains follow-up operations work. |
| Dashboard access failure | Check Access policy, issuer/audience, key rotation, domain routing, and token expiry. Keep authentication enforced during repair. |
| Cost anomaly | Set hard stop, inspect durable reservations and provider ledger, revoke provider credentials if necessary. Budget alerts alone do not stop charges. |
| Retirement | Disable scheduling and consumers; export retained data if required; remove only the recorded dedicated resources; revoke tokens and remove Access/DNS entries. Provider prepayment and domain registration are separate. |

After each pilot scan, review completion, unknown jobs, actual provider charges, CPU, and database writes. Once stable, spend about 15 minutes monthly reviewing usage, grouped dependency updates, token expiry, and drift. Quarterly, rehearse restoration in isolation and confirm the designated owner can access the private runbook. Recheck provider pricing and Cloudflare limits before increasing businesses, grid sizes, frequency, retention, or dashboard users.

## Official references

- [Cloudflare CLI for agents](https://developers.cloudflare.com/cf/agents/) and [Wrangler command reference mapping](https://developers.cloudflare.com/cf/wrangler/reference/).
- [Protect Workers with Access and Static Assets limitations](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) and [JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- [Workers Custom Domains, managed DNS, and certificates](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
- [Worker rollback behavior](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) and [D1 import/export](https://developers.cloudflare.com/d1/best-practices/import-export-data/).
- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and [observability pricing](https://developers.cloudflare.com/observability/pricing/).
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [deployment environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments), and [secure use](https://docs.github.com/en/actions/reference/security/secure-use).
