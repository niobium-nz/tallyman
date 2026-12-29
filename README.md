# Tallyman

Private Google Maps geo-grid rank tracking, designed for low maintenance and Cloudflare's free tier.

**Status: approved design, implementation pending.** This repository contains the architecture, detailed contracts, MVP-first delivery plan, infrastructure and operating procedures. The only active workflow validates these design artifacts; it does not provision services or call a ranking provider. The production frontend and API will share `tallyman.niobium.co.nz`.

Start with [the architecture](docs/design/architecture.md), then review:

Implementation agents: follow [roadmap #1](https://github.com/niobium-nz/tallyman/issues/1) and the [ordered ticket list](docs/design/implementation-plan.md#recommended-issue-order). Start at [foundation #2](https://github.com/niobium-nz/tallyman/issues/2); complete MVP before the history/export ticket.

| Document | What it resolves |
| --- | --- |
| [Detailed design](docs/design/detailed-design.md) | Scheduling, job recovery, spending controls, data model, API, dashboard and security |
| [Infrastructure and operations](docs/design/operations.md) | Environments, CI/CD, deployment, secrets, backups, monitoring and incident recovery |
| [Cost and capacity](docs/design/cost-model.md) | Verified free allowances, provider costs, workload estimates and upgrade thresholds; [account snapshot](docs/design/account-capacity.md) |
| [Implementation plan](docs/design/implementation-plan.md) | Delivery sequence, acceptance tests and production gates |
| [Decisions and source requirements](docs/design/decisions.md) | Prior investigation, retained requirements, changes and unresolved inputs |
| [SQL schema](docs/design/contracts/schema.sql) | Executable SQLite design of the durable job and spending ledger |
| [OpenAPI contract](docs/design/contracts/openapi.json) | Read-only dashboard endpoints and response schemas |
| [Pilot configuration](docs/design/contracts/pilot.example.json) | Disabled example for Mrs Bun Three Kings |

The initial workload is one business, five keywords, 49 points and one scan each Wednesday at 12:00 in `Pacific/Auckland`. At advertised DataForSEO Live rates, that is about **US$2.12/month for ranking data**, separately from a **target of US$0/month for Cloudflare infrastructure**. A free deployment must pass the CPU and quota gates in the design; it is not yet proven in the target account.

Validate the design locally with Python 3.11 or newer:

```sh
python3 scripts/validate_design.py
```

The public repository must contain only source, synthetic test data and public business reference information. Provider credentials, Access identities, operational logs, backups and real ranking history stay outside Git.
