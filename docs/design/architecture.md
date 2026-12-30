# Architecture

Status: approved baseline with owner review comments incorporated, 2026-12-29. Implementation is tracked in the linked GitHub issues; deployed validation remains a separate release gate.

## Recommendation

Build one small TypeScript application on Cloudflare Workers with Static Assets, D1, Queues, separate dispatch/maintenance Cron Triggers and Access. Use DataForSEO Live for ranking collection. React and Vite produce a static browser application; the Worker exposes a read-only JSON API and background handlers. There is no server to patch, separate frontend hosting service, custom password store or continuously running process.

The pilot's volume fits published free request, queue and storage allowances. **Free CPU feasibility is an explicit release gate**, especially cold JWT validation and parsing a real 100-result provider response. The target is $0 Cloudflare spend, not an unconditional guarantee. Ranking data still costs about $2.12 per annualized month for the initial 245 searches/week. [Cost and capacity](cost-model.md) identifies the limits and alternatives.

## System and trust boundaries

Production uses `https://tallyman.niobium.co.nz` for both static assets and `/api/v1`. CI/CD reconciles its Worker Custom Domain, managed DNS, certificate and Access policy. There is no separate API hostname. Account identifiers and the single approved login come from protected environment secrets and stay outside public configuration.

```mermaid
flowchart LR
    U[Authorised operator browser] --> A[Cloudflare Access]
    A --> W[Worker fetch handler]
    W --> S[Static dashboard assets]
    W --> D[(D1: config, job ledger, results)]
    C[Cron every 15 minutes] --> P[Worker planner and dispatcher]
    P --> D
    P --> Q[Cloudflare Queue: job IDs]
    Q --> J[Worker consumer: one job]
    J --> D
    J --> F[DataForSEO Live paid API]
    G[GitHub Actions verified release] --> W
```

Planner, consumer and HTTP handler are entrypoints in the same versioned Worker, not separately deployed microservices. D1 is the authoritative state store. Queue messages are disposable delivery hints. All bindings are environment-specific; deployed staging has synthetic fixtures and no provider credentials of any kind. External non-production integration runs separately in a trusted operator/sandbox-integration environment and uses the pinned free DataForSEO Sandbox host with one synthetic task. Only production collection may use the pinned paid Live host. The provider sees keywords, coordinates and search settings; non-production integration never sends customer search data. The browser sees only authenticated, derived rank data; provider credentials and competitor payloads never reach it.

The initial access model is one trusted organisation whose authorised users can view all configured businesses. Client-specific tenancy or per-business sharing requires a new authorization design before external users are invited. No Google OAuth integration is needed to measure rankings; the Business Profile API does not provide keyword-by-coordinate rank data.

## Collection and dashboard are independent

Collection persists results once. Viewing a page, changing a date, comparing scans or exporting CSV only reads D1.

```mermaid
sequenceDiagram
    participant Cron
    participant DB as D1
    participant Queue
    participant Worker as Consumer
    participant Provider as DataForSEO
    Cron->>DB: Atomically reserve scan and create jobs
    Cron->>Queue: Publish bounded batch of job IDs
    Queue->>Worker: Deliver one job
    Worker->>DB: Claim job and record paid submission intent
    Worker->>Provider: One Live request
    Provider-->>Worker: Search result or error
    Worker->>DB: Persist minimal result and terminal state
    Worker-->>Queue: Acknowledge after durable state
    Note over Cron,DB: Recovery never automatically resubmits a paid intent
```

The frontend is compiled HTML, CSS and JavaScript. After Access login, it requests a scan list and a grid from the API. The Worker queries indexed rows, returns JSON, and React renders ranks and charts. D1 does not generate a website; browser code turns stored observations into the interactive display. No historical files are embedded into a rebuilt HTML report.

## Components and why they exist

| Component | Responsibility | Maintenance choice |
| --- | --- | --- |
| Browser application | Business/keyword/date selection, grid, comparison, trends and CSV download | Static assets, client rendering, no SSR runtime |
| Worker HTTP entrypoint | Authenticate, validate bounded query inputs, read D1, return typed results | Read-only routes; no scan-triggering endpoint |
| Worker scheduled entrypoint | Reserve due scans, advance local schedules, dispatch small batches, reconcile stale work and finalize summaries | One UTC cron with timezone-aware local due dates |
| Worker queue entrypoint | Claim one job, make one provider request, normalize organic rank, persist result | Batch size 1, maximum concurrency 2, explicit acknowledgements |
| D1 | Immutable configuration, results, admission budgets, job state, audit and summaries | SQL migrations and explicit queries; no ORM or database server |
| Queue | Decouple a 245-job scan into small invocations | Managed delivery; no custom queue service or separate DLQ initially |
| Access | Managed login and allowlist for all service hostnames | Explicit Worker JWT validation as defence against routing mistakes |
| GitHub Actions | Validate contracts, then eventually test/build/promote immutable releases | One release authority; deployment is not activated by this design commit |

The proposed dependency set is React, Vite, TypeScript, a small schema-validation library, a maintained JWT library and Cloudflare's current CLI/test tooling. Keep SQL explicit, use native `fetch`, and avoid a provider SDK unless it simplifies the tested adapter. Pin versions and commit the lockfile when implementation starts.

## Workload and operating objectives

The initial profile is Mrs Bun Three Kings, centred at `-36.9088077, 174.7559719`, with a 7 by 7 grid at 750 m spacing and five terms. Public identity details and disabled defaults are in [the pilot example](contracts/pilot.example.json).

| Objective | Initial target and boundary |
| --- | --- |
| Schedule | Wednesday 12:00 Pacific/Auckland; target next 15-minute tick, acceptance within 30 minutes in healthy operation |
| Completion | Normal single-business scan within 3 hours; alert if not terminal after 6 hours; close remaining work at 24 hours |
| Dispatch shape | At most 25 jobs per tick; 10 ticks publish 245 jobs, about 2 hours 15 minutes from first to last batch |
| Freshness | Display last complete scan and current partial state separately; flag stale if last complete scan is older than 8 days |
| Dashboard | Advisory HTTP API p95 goal of 5 seconds at pilot load; latency alone does not block MVP release. Correctness, usability and Free CPU limits take priority. |
| Correctness | Unique business/local schedule slot; one automatic paid intent per job; errors never silently become rank 21 |
| Resilience | Duplicate queue delivery cannot cause automatic paid replay; a lost message remains visible in D1 |
| Retention | 13 months of minimal derived observations, with indices and compact operational data; no raw provider archives |
| Recovery | Same-account accidental changes: 7-day D1 Time Travel window; target restoration within 4 hours of owner response, with collection paused |

The owner confirmed 13-month retention and alert responsibility. Independent backups are not required; recovery relies on D1 Time Travel, with no guaranteed recovery from account/database deletion. Measure CPU and reject actual platform-limit failures, but do not impose a voluntary CPU p95/p99 budget below the platform's hard limit.

## MVP boundary

The MVP is a private current-ranking dashboard for the confirmed pilot: business/keyword selection, current and latest-complete grid, numeric ranks, quality/missing-data status, basic coverage, freshness, weekly collection and durable history. Access, budget controls, custom-domain CI/CD, operational pause, monitoring and a safe restore procedure are required for launch. Use a coordinate grid and table without a basemap dependency.

Historical before/after comparison, trend charts and CSV export follow the MVP. Their approved data model and API contracts remain the target design, but those routes and UI controls must not be advertised before implementation. Optional map tiles, Standard-provider support, client tenancy and independent backups are deferred.

Dispatching across several hours is a deliberate CPU and maintenance compromise. Every point has an observation timestamp; the dashboard reports the scan interval and does not claim simultaneous measurements. If opening hours or rapid rank changes make that interval unacceptable, tighten dispatch cadence only after measuring Free CPU and queue headroom.

## Security and geographic display

Protect the Worker and all assets with scoped Cloudflare Access. Use `run_worker_first` for API authentication and private HTML handling; disable unneeded `workers.dev` and preview hostnames. Any enabled alternate hostname must receive the same Access protection. Static Assets currently prevents relying on `ctx.access`, so validate `Cf-Access-Jwt-Assertion` with a maintained library, fixed issuer/audience and cached JWKS. Test cold authentication within the Free budget.

A coordinate grid, compass, distances and accessible data table are the baseline. An optional Leaflet basemap can be enabled with a tile source whose usage and attribution rules fit the private dashboard. OpenStreetMap's public tile service is best effort and has usage conditions, not a promised unlimited free hosting service. Tile failure must leave rank comparison usable. Automated tests use synthetic tiles; no Google Maps browser SDK or direct Google scraping fallback is included.

## Alternatives and evolution

| Alternative | Why it is not the baseline | When to reconsider |
| --- | --- | --- |
| Existing Azure/Python prototype | No existing source in this checkout; user now prefers free Cloudflare and low ongoing maintenance | Existing Azure operations or retaining Python becomes more important |
| DataForSEO Standard | Lowest data price, but adds submit/poll/retrieve/reconcile lifecycle | At several businesses, recurring savings justify the extra tested state machine |
| Cron-only D1 polling worker | Saves one managed resource, but reimplements delivery and backpressure | Queues are unavailable or measured limitations warrant it |
| GitHub scheduled collection | Adds another production runtime and provider secrets outside Cloudflare | Offline/manual collection replaces this web service |
| Workers Paid | More compute headroom but adds a recurring charge | Free CPU cannot meet tested requirements; owner explicitly accepts cost |
| R2 archives, external monitoring, Terraform | Extra policies, credentials and retention/state management | Independent automatic backups, organisation-scale IaC or stronger availability become requirements |

No plan upgrades, subscriptions, domain purchases or live scans are part of this design commit. Review [the detailed design](detailed-design.md), [operations](operations.md) and [implementation gates](implementation-plan.md) before activation.
