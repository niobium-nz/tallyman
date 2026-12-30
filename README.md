# Tallyman

Private Google Maps geo-grid rank tracking, designed for low maintenance and Cloudflare's free tier.

**Status: MVP implementation in progress.** The private dashboard, read API, durable collector, spending ledger and synthetic provider adapter are implemented and tested locally. CI checks source, contracts, local workerd/D1 behavior and desktop/mobile browsers. The production frontend and API will share `tallyman.niobium.co.nz`; no production deployment or live collection is active yet.

Start with [the architecture](docs/design/architecture.md), then review:

Implementation agents: follow [roadmap #1](https://github.com/niobium-nz/tallyman/issues/1) and the [ordered ticket list](docs/design/implementation-plan.md#recommended-issue-order). Select the earliest open ticket whose dependencies are satisfied; complete MVP before the history/export ticket. Follow [agent guidance](AGENTS.md) and the [PR approval handoff](docs/pr-approval-handoff.md) for exact-head review, native CI, approval, merge and applicable release monitoring.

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

For application development, use the Node version in `.node-version`:

```sh
npm ci --ignore-scripts
npm run check
npm run db:local
npm run seed:local
npm run dev
```

The local dashboard listens on `http://127.0.0.1:5173`. Bindings are local, collection starts paused and provider mode is synthetic. Local identity is accepted only on loopback. `npm run build` creates a local artifact with an explicit `fixture` mode. Production and staging builds require reviewed environment configuration; the foundation rejects those modes rather than guessing settings. No deployment command runs during install, tests or builds. External non-production provider integration uses the [DataForSEO Sandbox runner](docs/design/operations.md#non-production-provider-integration), not live endpoints. Its separate protected manual workflow is opt-in; normal fixture tests and releases never contact the provider or count as a sandbox check.

`seed:local` loads clearly labeled synthetic complete/partial grids into the local emulator. It cannot target a remote database. To run browser checks, install Chromium with `npx playwright install chromium` (or set `PLAYWRIGHT_CHROMIUM_PATH` to an installed binary), then run `npm run test:browser` after local migration and seeding.

Shared response types and runtime schemas come from OpenAPI. After changing the contract, run `npm run contracts:generate` and commit the generated files. See [infrastructure setup](scripts/infra/README.md) for protected inputs, [release promotion](scripts/release/README.md) for CI/CD, [owner operations](scripts/ops/README.md) for pause, retention and recovery, and [three-point calibration](scripts/calibration/README.md) for the controlled provider handoff. Deployed Free CPU, Access routing, recovery, live calibration and launch remain separate issue gates.

The public repository must contain only source, synthetic test data and public business reference information. Provider credentials, Access identities, operational logs, backups and real ranking history stay outside Git.
