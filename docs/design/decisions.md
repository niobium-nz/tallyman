# Decisions and source requirements

Status: approved baseline with owner review comments incorporated on 2026-12-29. Implementation remains pending. No cloud resources or paid searches were created during this design work.

## Source and scope

This design follows the conversation [Investigate Google Maps Rank Tracker](codex://threads/6b3126d5-b4fc-83ec-b15b-3c02a10bc0b1?hostId=durable). That conversation investigated the map-ranking feature advertised by Local SEO Bot and produced an Azure/Python prototype before comparing Azure with Cloudflare. The current request makes low maintenance, free Cloudflare usage and a reviewable design in `niobium-nz/tallyman` the priorities.

The repository was empty when inspected. Earlier prototype files belong to the earlier conversation's workspace and are not present here. This design uses the conversation's requirements and findings; it does not claim to have ported, rerun or inspected those files. Earlier demo rankings were simulated, not a production baseline.

| Requirement from the investigation | Design response |
| --- | --- |
| Google Maps ranking only | No posting, review management, content generation, SEO recommendations or Business Profile write access |
| Pilot Mrs Bun Three Kings | Owner-confirmed identity and centre carried into the disabled example |
| Five selected terms | `dumplings`, `bao buns`, `chinese food`, `pork buns`, `chinese takeaway` |
| 7 by 7 points, 750 m spacing | 49 stable points, 4.5 km side-to-side; actual coordinates persisted |
| Weekly when the business is open | Wednesday 12:00 Pacific/Auckland, with daylight saving handled in application scheduling |
| Private web dashboard | Access login, same-origin API, no storage-file downloads required |
| Before/after and trends | Immutable measurement series, saved weekly results, explicit missing-data states |
| Average rank, top 3 and top 10 | Organic top-20 scoring; valid absence scored 21; failures remain missing |
| Multiple businesses | Separate configuration and scans per business in one trusted organisation |
| Low operations burden | Managed services, one application, no VMs, no browser scraper or custom login database |
| Free Cloudflare target | Explicit small-workload limits and acceptance gates; provider fees remain separate |

The prior conversation identified the pilot using the connected Business Profile and a matching public website map link. The owner has now confirmed its identity, centre, keywords, opening hours and licensed use/retention of provider data. These are approved inputs, not live API verification results. Private discovery-volume analytics from that conversation are absent from this public repository.

## Architectural decisions

| ID | Decision | Reason and tradeoff |
| --- | --- | --- |
| ADR-01 | Workers Static Assets + one TypeScript Worker + D1 | One language and release unit; relational history and job state avoid rebuilding complete HTML archives |
| ADR-02 | Managed Queues with D1 as the durable authority | Small consumer invocations fit Free constraints; queue delivery can duplicate or expire without losing durable intent |
| ADR-03 | DataForSEO Live initially | One request/response flow; Standard saves about $1.49/month per pilot business but introduces submission, polling and retrieval state |
| ADR-04 | At most one automatic paid submission per job | A transport failure can hide a charge; sacrificing some results is safer than automatic paid replay |
| ADR-05 | Cloudflare Access, no application passwords | Existing managed identity boundary; JWT validation protects the Worker even if routing is misconfigured |
| ADR-06 | Configuration via validated Git/owner CLI | Avoid an admin UI, browser mutation routes and a separate permissions system initially |
| ADR-07 | GitHub Actions is the sole release authority | Checks, migrations and staging precede production; Cloudflare automatic Git deploys stay off |
| ADR-08 | `cf` CLI and `cloudflare.config.ts` for implementation | Current Cloudflare guidance for new projects; pin verified CLI and runtime versions when implementation starts |
| ADR-09 | No R2, KV, Durable Objects, Workflows or Terraform baseline | Each adds lifecycle and permissions work without resolving an initial requirement; D1 and Queues cover the job |
| ADR-10 | Map-independent grid first; optional licensed basemap | Core rank comparison works without paid tiles, a browser Google Maps SDK or a public tile service dependency |
| ADR-11 | Read-only API and no scan-on-view behavior | Opening or exporting the dashboard cannot create a paid query |
| ADR-12 | `tallyman.niobium.co.nz` serves both UI and `/api/v1` | One origin and Access policy; no separate API hostname |
| ADR-13 | Custom domain, DNS, TLS and Access are reconciled by CI/CD | Managed Worker Custom Domain setup replaces a manual deployment prerequisite; never create a competing CNAME |
| ADR-14 | MVP first, with historical analysis following launch | Current grid, collection, correctness and operations precede comparison, trends and exports |
| ADR-15 | Latency is advisory; Free CPU is still a hard constraint | HTTP API p95 goal relaxed to 5 seconds; no voluntary CPU percentile gate below the platform limit |

Splitting jobs addresses invocation limits but does not prove the real provider response fits the Free CPU limit. Nor does a queue provide exactly-once provider charging.

## Approved review decisions

These decisions are accepted and must not be presented as unanswered approvals in implementation tickets:

| Area | Approved direction |
| --- | --- |
| Domain | Production `tallyman.niobium.co.nz` for frontend and API. CI/CD manages its custom-domain binding, DNS, certificate and Access protection. |
| Account | Account selected privately. Account identity/ID and private Access membership must not appear in the public repository, tickets, logs or build artifacts. |
| Access | Exactly one owner-approved login initially, supplied privately through an environment secret. No wildcard or inferred additional membership. |
| Free eligibility | Confirmed by the owner. Inspect current account usage through the selected connection before provisioning; usage is time-sensitive, not an approval to upgrade. |
| Free capacity acceptance (2 Jan 2027) | Owner accepted [risk-managed Free-tier capacity](free-capacity-acceptance.md): actual intended Free plans, conservative forecast and latest available honest partial/unknown usage; reject known pressure, prove representative deployed load and bounded quota deferral. Incomplete daily telemetry alone is not a failure or guaranteed headroom. No paid upgrade or other gate waiver. |
| Provider | Terms accepted. Credentials will be supplied as protected GitHub environment secrets when implementation needs them. |
| Provider budget | Owner reports a $1 development limit; $20/month is approved only after production release. Verify actual provider limit/reset semantics and never raise the limit early. |
| Application budget | Keep the existing conservative $5/month admission limit; add a cumulative $1 development-phase reservation ceiling. These controls are separate from the provider's future $20/month maximum. |
| Pilot | Identity, centre, keywords, opening hours and licensed use/retention confirmed. |
| Retention and operations | 13 months and owner responsibility for alerts confirmed. Independent backups are not required. D1 Time Travel and restore rehearsal remain in scope. |
| Performance | Advisory HTTP API p95 goal of 5 seconds. Correctness, cost and low maintenance take priority; platform CPU limits remain mandatory. |
| Release validation | Verify actual deployed CPU, provider completeness and Access routing; verify application recovery with the [practical isolated worker rehearsal](operations.md#practical-staging-recovery-rehearsal). Distinguish local recovery from native Cloudflare service proof. Optimize within Free first; any paid plan remains a separate owner decision. |

## Remaining implementation prerequisites

Supply the named secrets in [operations](operations.md#authentication-and-secrets) when the corresponding implementation ticket reaches provisioning or calibration. Do not put secret values in issues or ask the owner to repeat confirmed product decisions. Account allowance inspection, real deployed verification and successful pilot results remain evidence to collect; design approval does not claim those checks have passed.

Follow the MVP-first issue roadmap in [the implementation plan](implementation-plan.md). Basemaps, Standard-provider support, external tenants and independent backups are outside the MVP.
