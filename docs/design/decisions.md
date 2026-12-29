# Decisions and source requirements

Status: proposed for review. Researched on 2026-12-29. No cloud resources or paid searches were created during this design work.

## Source and scope

This design follows the conversation [Investigate Google Maps Rank Tracker](codex://threads/6b3126d5-b4fc-83ec-b15b-3c02a10bc0b1?hostId=durable). That conversation investigated the map-ranking feature advertised by Local SEO Bot and produced an Azure/Python prototype before comparing Azure with Cloudflare. The current request makes low maintenance, free Cloudflare usage and a reviewable design in `niobium-nz/tallyman` the priorities.

The repository was empty when inspected. Earlier prototype files belong to the earlier conversation's workspace and are not present here. This design uses the conversation's requirements and findings; it does not claim to have ported, rerun or inspected those files. Earlier demo rankings were simulated, not a production baseline.

| Requirement from the investigation | Design response |
| --- | --- |
| Google Maps ranking only | No posting, review management, content generation, SEO recommendations or Business Profile write access |
| Pilot Mrs Bun Three Kings | Public listing identity and centre carried into the disabled example; recheck before first paid scan |
| Five selected terms | `dumplings`, `bao buns`, `chinese food`, `pork buns`, `chinese takeaway` |
| 7 by 7 points, 750 m spacing | 49 stable points, 4.5 km side-to-side; actual coordinates persisted |
| Weekly when the business is open | Wednesday 12:00 Pacific/Auckland, with daylight saving handled in application scheduling |
| Private web dashboard | Access login, same-origin API, no storage-file downloads required |
| Before/after and trends | Immutable measurement series, saved weekly results, explicit missing-data states |
| Average rank, top 3 and top 10 | Organic top-20 scoring; valid absence scored 21; failures remain missing |
| Multiple businesses | Separate configuration and scans per business in one trusted organisation |
| Low operations burden | Managed services, one application, no VMs, no browser scraper or custom login database |
| Free Cloudflare target | Explicit small-workload limits and acceptance gates; provider fees remain separate |

The prior conversation identified the pilot using the connected Business Profile and a matching public website map link. The exact Place ID, CID and coordinates in the example are inherited evidence, not newly verified in this task. Private discovery-volume analytics from that conversation are absent from this public repository.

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

Splitting jobs addresses invocation limits but does not prove the real provider response fits the Free CPU limit. Nor does a queue provide exactly-once provider charging.

## Inputs needed before implementation goes live

These are release gates, not blockers to reviewing the design:

1. Choose the Cloudflare account and Access login allowlist; confirm available account-wide allowances and Free plan eligibility. Choose an existing hostname or use supported Worker-level Access on a service hostname after testing all routes.
2. Supply DataForSEO credentials privately, accept provider terms and set provider-side cost limits. Confirm a small paid calibration allowance and the monthly application budget.
3. Reconfirm the pilot identity, centre, keywords, opening hours and licensed use/retention of provider data. A provider subscription does not itself establish Google authorization.
4. Confirm proposed 13-month result retention, owner responsible for alerts, and whether independent backups are required.
5. Verify real deployed CPU, provider completeness, Access routing and recovery behavior. If Free cannot pass, first reduce work per invocation or response depth while preserving completeness; any paid plan is a separate owner decision.

The example's weekly schedule and $5 monthly admission budget are proposals for a single business. No unrequested business profiles, private search counts or live rankings are published.
