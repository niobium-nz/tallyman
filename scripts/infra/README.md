# Infrastructure bootstrap

This privileged Node 24 tool reconciles the approved Cloudflare infrastructure using documented REST APIs. It does not deploy application code, migrate data, call the ranking provider, enable scans, or enable Cron Triggers. Initial Workers return HTTP 503 and contain no private data. Existing application code is never overwritten by bootstrap.

Run from a trusted repository checkout with protected environment values already injected by the runner:

```sh
node scripts/infra/bootstrap.mjs --plan --environment staging
node scripts/infra/bootstrap.mjs --apply --environment staging
node scripts/infra/bootstrap.mjs --plan --environment production
node scripts/infra/bootstrap.mjs --apply --environment production
node --test tests/infra/*.test.mjs
```

There is no default mode or cloud environment. `--plan` only reads remote state and does not create local files. `--apply` repeats discovery before mutations; it does not trust an old plan artifact. GitHub infrastructure jobs must use a shared concurrency group with `cancel-in-progress: false`, a protected environment, trusted source, and a durable manifest artifact. The local exclusive lock supplements that CI concurrency control; it cannot coordinate runners on different machines.

## Required protected inputs

Supply `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`, and `TALLYMAN_ACCESS_EMAILS` through environment secrets. The last value must contain exactly the single approved individual address, without wildcards, lists or a domain rule. None of these values is printed or persisted. Never pass secret values as CLI arguments or enable shell tracing.

Optionally supply protected `ACCESS_SERVICE_TOKEN_ID`, the client ID of an existing dedicated Access service token, to permit authenticated read-only release smoke tests. Bootstrap looks up that exact client ID in the account's service-token inventory and requires exactly one enabled, unexpired token without a leak report. It creates only a managed Service Auth (`non_identity`) policy whose primary include rule is `service_token.token_id` for the resolved token resource ID. It never creates, rotates or prints tokens and does not need the client secret. Prefer a separate token in each GitHub environment; an explicitly supplied shared token is also supported. The release job separately requires its protected client ID and secret and the machine policy. The Worker still validates the signed Access assertion and restricts machine requests to read-only routes.

An initial owner-only bootstrap may omit the machine identity. Once its machine policy is recorded, missing configuration fails closed rather than dropping or broadening that policy. Only the recorded owner and optional machine policies are accepted. All other policy IDs cause a conflict. A legacy v1 manifest without `servicePolicyId` is read as null. Only the machine **policy** ID may enter the manifest; its token resource ID, client ID and secret never do. The infrastructure token additionally needs service-token inventory read permission when this feature is configured.

The infrastructure token needs only `Billing Read` for account subscriptions. It must also be able to read the selected zone and DNS, and manage Workers scripts/Custom Domains, D1, Queues, Access applications/policies, and the Access organization/identity providers. It also needs Access user inventory for the seat check and zone Workers Routes Write for Custom Domain management and conflict detection. Use account and zone restrictions supported by the API; do not assume resource-level scoping. Bootstrap and release never create, upgrade, cancel or otherwise edit subscriptions. One-time Access enrollment and any associated terms are handled separately by the account owner; do not grant Billing Write to the project token.

If inspection is denied, the script exits with a fixed endpoint category, HTTP status and numerical error codes, never raw API messages, URLs or identifiers. Initial discovery reads zone details first, then account subscriptions, D1, Queues, Workers scripts and Custom Domains, followed by resource-specific settings, DNS/routes and Access inventories. The category identifies the permission family that failed; it does not infer whether a 403 means missing scope, account restriction or an owner prerequisite. A missing billing profile or owner-only prerequisite must be resolved through the protected setup flow before retrying. A 403 is never treated as a nonexistent resource. There is no fallback that assumes Free or enables a paid plan. Existing organization settings are reused without changes. If email one-time PIN authentication is absent, the tool adds that identity provider and restricts the application to it.

A permission set for the current bootstrap endpoints is below. These are API catalog names; the dashboard commonly labels `Write` as `Edit`. Restrict account permissions to the selected project account and zone permissions to `niobium.co.nz`. Preserve existing narrower policies where they already satisfy the endpoints; do not add every alternative permission listed by Cloudflare.

| Scope | Permission | Required operation |
| --- | --- | --- |
| Selected account | `Billing Read` | Inspect subscriptions; sufficient for the read-only plan |
| Selected account | `Workers Scripts Write` | Manage the Worker, Custom Domain, queue and queue consumer; the current queue endpoints accept this permission, so an additional `Queues Write` grant is unnecessary |
| Selected account | `D1 Write` | Inventory/create the isolated database, run queries and migrations, and perform reviewed Time Travel recovery |
| Selected account | `Access: Apps and Policies Write` | Manage the exact-host app and its managed policies |
| Selected account | `Access: Organizations, Identity Providers, and Groups Write` | Initialize Access and email PIN; also permits the seat inventory read |
| Selected zone | `DNS Read` | Inspect the zone and DNS conflicts; the zone-details endpoint accepts this permission |
| Selected zone | `Workers Routes Write` | Manage Custom Domains in this zone and detect route conflicts; Custom Domain changes also require the account-side Workers Scripts grant |
| Selected account, only with a machine identity configured | `Access: Service Tokens Read` | Resolve the existing exact service token; no token creation or rotation |

The first owner-only bootstrap can omit the machine identity, but the release pipeline requires it. Include `Access: Service Tokens Read` when preparing the token for the complete bootstrap/deployment workflow so adding the machine identity does not require another permission update. This is inventory permission, not permission to create or rotate service credentials.

The later deployed measurement collector additionally needs selected-account `Workers Observability Write` (dashboard: Workers Observability Edit) for its read-only telemetry-query POST. No additional Queues permission is needed when selected-account `Workers Scripts Write` already covers these Queue endpoints. Existing selected-zone DNS Write satisfies the corresponding reads; do not add a duplicate Read grant. The [Workers authorization guide](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains) requires both account Workers Scripts Write and zone Workers Routes Write for Custom Domain management, even though the endpoint's alternative-permission metadata does not list that additional zone condition.

Do not request Account Analytics, R2, KV, Pages, Containers, API-token management or other unrelated permissions for this implementation. Future automatic usage adapters must be assessed against their actual endpoints when implemented.

An organization, an active zone or a zero-dollar quote alone does not establish an active entitlement. Before any infrastructure change the tool verifies one existing `teams_free` subscription at numeric price zero in the documented `Provisioned` or `Paid` state. `Paid` is a lifecycle label, not approval for a nonzero price. Only `Cancelled` and `Expired` are ignored. A trial, pending/failed/unknown state, unknown price, contradictory plan or incomplete inventory blocks the run. Workers defaults to Free when its subscription is absent. If enrollment is missing, use the owner setup flow to review any terms; do not treat a successful organization lookup, an API permission error or a prior plan run as consent. No API-token management permission belongs on the deployment token. A token owner can edit an existing token's policies in place through the dashboard or the token-management API without rotating it. If replacement is necessary, update the relevant protected GitHub secrets. For the same secret name, environment values take precedence over repository values; staging and production each resolve their own `CLOUDFLARE_API_TOKEN`.

The inventory verifies the selected zone belongs to the supplied account, active subscriptions have no paid Workers or Access plan, resource count headroom, D1 current storage, and Access seat headroom. The absence of a Workers paid subscription is the default Free case. This does **not** establish available request, queue-operation, D1 read/write or log-ingestion quotas for the current day. Those shared usage measurements, deployed CPU checks, and owner-authenticated frontend/API checks remain release gates. Unknown D1 sizes or Access seat flags stop the tool instead of counting as zero.

## Manifest and application configuration

Each environment persists an atomic checkpoint to `infra/environments/<environment>.json`. Override the directory with `--state-dir PATH`. The complete schema is below; null identifiers mean bootstrap has not reached that resource yet. Real identifiers are populated from API results, not invented or inferred from names.

```json
{
  "schemaVersion": 1,
  "environment": "staging",
  "hostname": "staging.tallyman.niobium.co.nz",
  "workerName": "tallyman-staging",
  "ownership": { "marker": "tallyman:v1:staging", "workerCreated": false },
  "database": { "name": "tallyman-staging", "id": null },
  "queue": { "name": "tallyman-staging-jobs", "id": null },
  "access": { "applicationId": null, "policyId": null, "servicePolicyId": null, "audience": null, "issuer": null },
  "domain": { "id": null }
}
```

Production substitutes `production` for `staging` in resource names and uses `tallyman.niobium.co.nz`. Load both manifests before deployment and reject matching database, queue or Access application IDs. The CLI performs that validation on bootstrap and additionally checks live Worker bindings and queue producers/consumers. Public manifests may contain these resource identifiers, the issuer, audience and hostnames. Account/zone IDs, allowlists, raw inventories and API responses must never enter them. Unexpected schema fields are rejected.

The application `cloudflare.config.ts` should consume `workerName`, `hostname`, `database.id/name`, `queue.id/name`, and `access.issuer/audience`. Keep `workersDev:false`, `previewUrls:false`, Worker-first static assets, and `SCANS_ENABLED=false` until the release controls authorize activation. Staging has no provider secrets. Queue consumption is batch 1, concurrency 2, three retries, 60-second retry delay. Retention is fixed to 86,400 seconds. Bootstrap intentionally refuses an already active schedule or enabled scans; an ordinary running production deployment uses the separate release/inspection workflow instead of bootstrap.

## Ownership, recovery and readiness

Existing resources must match their manifest identifiers and deterministic names. Consumer writes use the documented `script_name`. Readback accepts `script_name` or the observed `script` only when every supplied value matches the owned Worker. Any supplied Queue ID/name must also match. A readback conflict is not authorization to recreate the consumer. Name similarity alone is not ownership proof. Unknown resources, missing recorded resources, overlapping Access apps/path rules, additional policies, other queue consumers/producers, conflicting DNS records or Worker Routes stop reconciliation before mutation. No deletion, automatic adoption, hostname transfer, DNS-record write, R2 creation or certificate-plan change is implemented.

A nonempty Worker `RECOVERY_LOCK` binding other than the explicit literal `clear` blocks both plan and apply before mutation. This incident lock lives outside D1 and remains authoritative after a database restore. An unreadable or incorrectly typed lock fails closed. Bootstrap never clears it; complete the approved recovery workflow first. Only an absent binding or a plain-text value of exactly `""` or `"clear"` is treated as unlocked.

Preserve checkpoints on **every** job outcome, including failed applies. A network failure during mutation is ambiguous; the API client never automatically replays it. If Cloudflare completed creation but the response or manifest checkpoint was lost, bootstrap deliberately refuses the now-unrecorded resource on the next run. Recover by inspecting that exact resource through the protected administrative channel, reviewing ownership, and restoring the permitted manifest fields. Do not delete the resource to make a retry pass. Validate the recovered manifest with `--plan`. A missing recorded resource likewise requires explicit recovery, not silent replacement. Keep failed artifacts private even though the manifest schema itself permits public review. Remove a stale local `.bootstrap.lock` only after confirming no apply is running.

Readback supports the legacy exact hostname alone or the API mirroring it as a single `{type: "public", uri: "<exact hostname>"}` destination. In this response, `public` identifies an Internet hostname, not a public Access policy. Additional destinations, paths, overrides and unfamiliar fields are not accepted. Writes and policy membership do not change to repair an equivalent representation.

The Access app, exact single-owner policy and optional exact-token machine policy are created and read back before a routable hostname is attached. Workers Custom Domains supplies managed DNS and the exact-host TLS certificate, including the multi-level staging hostname. The tool never creates a CNAME to `workers.dev`. It disables Workers subdomain previews and Custom Domain previews, reads all resources back, resolves the hostname, and requires a certificate-valid HTTPS redirect to the exact Access issuer for `/`, `/api/v1/health` and a static-asset path. These unauthenticated checks cannot prove owner login; that is a separate authenticated release smoke test.

DNS/TLS/Access propagation is retried for about two minutes. A missing managed certificate identifier or failed readiness check exits nonzero and blocks promotion while preserving created state. Rerun after propagation; never bypass Access to make a smoke test pass. An empty successful action list on a second apply means no Cloudflare mutations were needed. The manifest file may still be atomically checkpointed.

## API references

Request shapes were checked against Cloudflare's official OpenAPI schema and documentation on 2026-12-30. Endpoint groups used:

- [Account subscriptions](https://developers.cloudflare.com/api/resources/accounts/subresources/subscriptions/): read current plans; no subscription writes.
- [D1 databases](https://developers.cloudflare.com/api/resources/d1/subresources/database/): inventory and create.
- [Queues](https://developers.cloudflare.com/api/resources/queues/): inventory, retention and Worker consumer settings.
- [Workers scripts](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/): a denying initial script, settings/subdomain/schedule inventory.
- [Workers Custom Domains](https://developers.cloudflare.com/api/resources/workers/subresources/domains/) and [managed DNS/TLS behavior](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
- [Access](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/): organization, identity provider, user, application and policy APIs.
- [DNS records](https://developers.cloudflare.com/api/resources/dns/subresources/records/) and [Worker Routes](https://developers.cloudflare.com/api/resources/workers/subresources/routes/): read-only conflict inspection.

Synthetic tests cover a clean bootstrap, separate environments, repeat-apply idempotency, dry-run behavior, private output, conflicting ownership/DNS/Access, route interception, capacity and paid-plan rejection, queue limits, prohibited staging secrets, ambiguous failures, pagination and Access/DNS/TLS readiness. They do not substitute for a protected live staging run.

### Optional production monitoring principal

First merge and verify the optional-compatible code with the existing singleton machine policy and no monitoring input. Only after that release succeeds, the owner creates a separate service credential named `tallyman-production-monitor` without API privileges. The pair is stored privately in the `monitoring` environment only; its client ID alone is stored as `MONITORING_ACCESS_SERVICE_TOKEN_ID` in the production environment. No secret value or token resource/client ID enters the manifests or logs. Staging rejects a monitoring ID, and remains singleton.

Serialize enrollment with all release and operator work. Run the protected production plan and require exactly one recorded machine-policy action, then the normal required-reviewer apply. Both verify the exact canonical current main and protected workflow context. Immediately before the sole PUT, repeat the exact preflight; after the PUT, independently verify the pair, unchanged remaining inventory and policy settings (only the include set and read-only policy update timestamps may differ), unchanged manifest, and managed DNS/TLS/anonymous readiness. The enrollment branch returns without entering generic reconciliation or recording any ownership checkpoint. The old primary selector must be exact and unchanged, and the managed policy must end with exactly two distinct direct service-token selectors, OR semantics, no other rules, unchanged decision/name/precedence and owner/app coverage. An unexpected policy, missing configured monitor in an existing pair, or other simultaneous infrastructure action stops. No token creation/rotation/delete occurs through infrastructure. Verify both applications and anonymous denial, owner policy and exact machine readback, then manually verify the fixed production health probe without activating its scheduled gate. No update to staging credentials, host, membership or provider controls.

### Readback of the application policy mirror

Cloudflare's application inventory can include a full mirror of the same two
policies returned by the policies endpoint. The initial protected monitoring
enrollment made its one intended machine-policy PUT; independent readback
confirmed the exact original and monitor principals, unchanged owner policy and
other resources. Its stricter readback reported failure because the application
record mirrored the machine include list and updated timestamp. The corrected
comparison verifies the exact two recorded IDs, full machine-selector semantics
(or unchanged reference-only entries), and normalizes only the recorded
machine entry's expected include and read-only timestamps. Preserve the mirror
array shape/order, owner's entry and all other application/resource fields.
Never repeat an already successful or ambiguous PUT to repair a local readback
classification; use a read-only plan and exact actual state to qualify the
already-enrolled pair.

### Ordinary staging infrastructure during the deployed gate

Before deploying this guard, the owner-controlled protected staging environment
metadata `TALLYMAN_STAGING_GATE_HOLD` must be configured as exactly
`unclaimed-v1` after verifying there is no epoch. This is one categorical
state and not an access credential; do not configure a repository-level or
organization-level fallback. Never automatically reset `held-v1` or
`closed-v1` to unclaimed. See [gate epoch admission](../gates/EPOCH-GUARD.md).

Staging apply requires an admitted state before any Cloudflare access or
manifest checkpoint. Established owned staging Worker/DB/Queue identities and
their exact epoch journal are checked read-only before mutation. A held or
unknown staging plan explicitly reports that ordinary planning is not
evaluated, with no effects; a valid-state plan also checks actual journal
consistency. A genuine first denying bootstrap with an empty database is the
only pre-schema exception, requiring explicit unclaimed state, verified
initial resource/Worker metadata and no application schema objects. If a
Worker already exists, require exact verified ownership, its sole current
100% deployment and exact active version ID's same five denying maintenance
bindings as its current settings; latest/current settings alone cannot
authorize a pre-schema retry. Missing audit
schema on an established application is not evidence of absence. Production
infrastructure reconciliation and the dedicated monitor enrollment path stay
unchanged. Active gate containment and exact original restoration are
separate reviewed operations; this check neither starts fixtures nor relaxes
incident recovery or ordinary release guards. No actual epoch is configured
or claimed by this source.

The infrastructure workflow requires a clean checkout of the two fixed
ownership manifest paths before applying. After reconcile, including a
partial failure, it detects only actual tracked or untracked changes to
those paths and emits a categorical change flag. Persistence and recovery
artifact upload run only when a real local ownership checkpoint changed
one of those files. An early hold or a D1 epoch admission refusal leaves
the clean manifest untouched and cannot trigger persistence of a stale
checkout. Production retains the same resource/monitor admission rules;
unchanged manifest enrollment does not write a checkpoint.
