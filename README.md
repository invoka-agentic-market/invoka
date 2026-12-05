# Invoka

**Call any analysis service by its ENS name, and let an agent pay for it.**

[Live app](https://invoka-iota.vercel.app) · [Transparency page](https://invoka-iota.vercel.app/transparency) · [Full reference](docs/reference.md)

Every service is an ENS name. The name's records hold the price, the wallet that gets
paid, the endpoints to call, and a SHA-256 of the exact code that will run. A buyer
agent reads those records, checks the service's payment request against them, pays for
one run in USDC with x402, and writes the purchase back onto its own ENS name. Nothing
is hardcoded and nothing is hidden: anyone can read the same records and the same receipts.

The analyses here are laboratory ones because that is the data we know. The marketplace
itself is domain-agnostic. A service is just a name with a price, an endpoint and a code
hash, so the same machinery works for any analysis someone will pay for, one run at a time.

## Services

Published under [`invoka.eth`](https://sepolia.app.ens.domains/invoka.eth) on Sepolia (ENSv2). The parent
name is configurable, not hardcoded.

| ENS name | What it does | Files | Price |
| --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | Finds and integrates chromatographic peaks; returns a peak table | 1 | 0.50 USDC |
| `gcms-identify.invoka.eth` | Peaks plus compound identification from an offline spectral library, with PubChem names | 1 | 1.00 USDC |
| `gcms-compare.invoka.eth` | Compares runs: alignment, correlation, matched peaks, PCA, verdict | 2–10 | 1.00 USDC |
| `ld50-fit.invoka.eth` | Dose-response curve from counted outcomes: LD50/LC50 with a 95% confidence interval | 1–6 | 0.50 USDC |

Buyer agent: `concierge.invoka.eth`.

## What is built

- **ENS as the directory.** Each service is an ENSv2 subname on Sepolia carrying its
  description, price, payment token and network, endpoints (web, MCP, A2A) and
  `xyz.invoka.code`, a hash of the analysis source. The app resolves names and compares
  that hash with the running code, so "code changed" is visible before anyone pays. Each
  service also has an ERC-8004 identity. `pnpm --dir ens verify` checks all of it against
  the chain and the live site.
- **Payment with x402.** EIP-3009 USDC on Base Sepolia. The service answers 402 with its
  terms; the agent refuses to sign if they disagree with ENS. No gas and no wallet pop-up.
- **Funding with Uniswap.** Short of USDC, the agent buys exactly what it needs with ETH
  through SwapRouter02 (v3, exact output) in the same run, just before paying.
- **Governance with Bloxchain.** The budget sits in a governed account. The agent's role
  can only request a time-locked ETH top-up; it cannot move money, and cannot approve its
  own request. The owner approves with one signature on the Approvals page.
- **Your own agent.** Each user can create an agent under `agents.invoka.eth`, owned by
  their wallet, with its own spending limit. It pays, records its purchases on its own ENS
  name, and can be withdrawn from at any time.
- **Agent-to-agent access.** Every service is also an MCP tool and an A2A agent card, so an
  outside agent can discover, pay for and run an analysis without the web app.
- **Real analyses.** GC-MS peak detection, identification against a 15,538-spectrum offline
  library, and a probit/logit dose-response fit whose confidence intervals are checked
  against base R's `glm`.

## Quick start (local)

Requirements: Python 3.11+, Node 22+, pnpm.

```bash
# 1. API on :8000
cd api
python3 -m venv .venv && .venv/bin/pip install -e ".[dev]"
cp .env.example .env
.venv/bin/uvicorn app.main:app --port 8000

# 2. Web app on :3000 (in another terminal)
cd web
cp .env.example .env.local   # set ENS_PARENT_NAME to the published name
pnpm install && pnpm dev
```

Open http://localhost:3000. Services that ENS does not name yet appear only with
`DRAFT_SERVICES=1`, marked "not on ENS yet".

Tests: `cd api && .venv/bin/python -m pytest`, `pnpm --dir web build`, `pnpm --dir ens typecheck`.

## Repository layout

```
api/    Python (FastAPI). Analyses, services, reports, ENS record builder, MCP endpoint
web/    Next.js. Finds services on ENS, shows their records, runs and pays for them
ens/    TypeScript (viem). Publishes records to ENS; CLI and MCP server to find and call services
docs/   Reference, deployment, sponsor runbooks
```

## Documentation

| Document | What is in it |
| --- | --- |
| [docs/reference.md](docs/reference.md) | Everything in detail: how each analysis works, every on-chain transaction, ENS records, the API, known limits |
| [docs/deployment.md](docs/deployment.md) | Hosting on Vercel and the ENS publishing handoff |
| [docs/sponsor-demo.md](docs/sponsor-demo.md) | The sponsor flow, its evidence and handoffs |
| [docs/ens-agents.md](docs/ens-agents.md) | How the agents live on ENSv2 |
| [docs/agents.md](docs/agents.md) | How an AI agent uses the services |
| [FEEDBACK.md](FEEDBACK.md) | Notes for the Uniswap and Bloxchain teams |
| [AGENTS.md](AGENTS.md) | Repository ownership and verification |

## License

MIT. See [LICENSE](LICENSE).
