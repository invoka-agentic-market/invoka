# Invoka

**Agents that check what they buy before they pay.**

[Live app](https://invoka-iota.vercel.app) · [Transparency page](https://invoka-iota.vercel.app/transparency) · [Full reference](docs/reference.md)

Agents are starting to pay other agents, and today they pay blindly: a service asks for
money and the buyer has no way to know what it is paying for. In Invoka every service is an
ENS name, and the name commits to everything: the price, the wallet that gets paid, the
endpoints, and a SHA-256 of the exact code that will run.

Before it signs anything, the buyer agent runs four checks:

1. **The name resolves** to a payee, a price and a payment token.
2. **The running code is the code on ENS**: the hash the service reports equals `xyz.invoka.code`.
3. **The x402 request matches ENS**: same price, payee, network and token.
4. **The price is within the agent's cap.**

If any check fails, the agent refuses to pay and shows the ENS value next to the service's value.
If all pass, it pays one run in USDC with x402 and writes the purchase back onto its own ENS
name. The same checklist runs in the web app, the CLI, the MCP server and over A2A.

Anyone can sell: an outside seller lists their own x402 endpoint as `<label>.market.invoka.eth`,
a name their wallet owns, and buyer agents find and pay it with the same checks.

## Services

Published under [`invoka.eth`](https://sepolia.app.ens.domains/invoka.eth) on Sepolia (ENSv2). The parent
name is configurable, not hardcoded.

| ENS name | What it does | Input | Price |
| --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | Finds and integrates chromatographic peaks; returns a peak table | 1 mzML | 0.50 USDC |
| `gcms-identify.invoka.eth` | Peaks plus compound identification from an offline spectral library, with PubChem names | 1 mzML | 1.00 USDC |
| `gcms-compare.invoka.eth` | Compares runs: alignment, correlation, matched peaks, PCA, verdict | 2–10 mzML | 1.00 USDC |
| `explain-tx.invoka.eth` | Explains any EVM transaction in plain English: who sent what to whom, the decoded call, token transfers, fee | a tx hash | 0.05 USDC |
| `ld50-fit.invoka.eth` | Dose-response curve from counted outcomes: the 50% dose with a 95% confidence interval (an LD50/LC50 when the endpoint is death) | 1–6 CSV/Excel | 0.50 USDC |

Buyer agent: `concierge.invoka.eth`. Third-party services: `<label>.market.invoka.eth`, listed
on the app's Market page or with `pnpm --dir ens list-service` (see [docs/market.md](docs/market.md)).

## What is built

- **ENS as the directory.** Each service is an ENSv2 subname on Sepolia carrying its
  description, price, payment token and network, endpoints (web, MCP, A2A) and
  `xyz.invoka.code`, a hash of the analysis source. The app resolves names and compares
  that hash with the running code, so "code changed" is visible before anyone pays. Each
  service also has an ERC-8004 identity. `pnpm --dir ens verify` checks all of it against
  the chain and the live site.
- **Payment with x402, after four checks.** EIP-3009 USDC on Base Sepolia. The service
  answers 402 with its terms; the agent signs only if the name, the code hash, the terms and
  its cap all check out. No gas and no wallet pop-up. `web/scripts/tamper-demo.mjs` runs a
  service with one changed line, a higher price or another payee, and shows the refusal.
- **An open market.** Sellers list an x402 endpoint; the server checks that its 402 asks for
  exactly the listed terms before registering `<label>.market.invoka.eth` to the seller's
  wallet. A seller's code hash is shown as declared, not verified.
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
- **Real services.** `explain-tx` decodes transactions on Ethereum, Base and their testnets
  (ERC-20/721, WETH, Uniswap routers, Multicall3, ENS, EIP-3009). GC-MS peak detection and
  identification against a 15,538-spectrum offline library, with a clear warning when a file
  has no full-scan data. A probit/logit dose-response fit checked against base R's `glm`.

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

Tests: `cd api && .venv/bin/python -m pytest`, `pnpm --dir web build`, `pnpm --dir ens typecheck`,
`pnpm --dir ens test`, and in `web/`: `node --test scripts/trust.test.mjs scripts/market.test.mjs scripts/user-agents.test.mjs`.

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
| [docs/market.md](docs/market.md) | Listing a third-party service |
| [FEEDBACK.md](FEEDBACK.md) | Notes for the Uniswap and Bloxchain teams |
| [AGENTS.md](AGENTS.md) | Repository ownership and verification |

## License

MIT. See [LICENSE](LICENSE).
