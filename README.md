# Invoka

**Call any service by its ENS name.**

The [Vercel deployment runbook](docs/deployment.md) covers the public synthetic sample, Preview and Production checks, and the ENS publishing handoff. See [AGENTS.md](AGENTS.md) for repository ownership and verification.

The [sponsor integration status](https://invoka-agentic-market.vercel.app/sponsors) shows ENS discovery, a live Uniswap funding quote and ParticleCS governance evidence. The page is linked from the public sample section. The [sponsor runbook](docs/sponsor-demo.md) describes the flow, evidence and handoffs.

On the [hosted app](https://invoka-agentic-market.vercel.app), connect a wallet to analyze one private mzML or mzML.gz file and reopen the saved report from **My reports**. The free pilot currently accepts files up to 24 MiB and five uploads per wallet per UTC day. Visitors can open **Try the public sample** to see a reproducible result.

Signed-in chat offers **Standard** for service selection and ordinary questions, and **Deep reasoning · Nebius** when its credentials are configured. Use **Ask about this report** on a private result to ask about its measured peaks. The response is based on the peak summary selected by the report owner.

*Invoka* comes from the Latin *invoca*, "call upon": you invoke a service by its name.

Every service has its own ENS name, for example `gcms-profile.invoka.eth`.
The name's records say what the service does, where to call it, which code it runs and where its past reports are.
A person (through the web app) or an AI agent (through MCP) only needs the name: everything else is read from ENS.
Agents pay each other with **x402**: a buyer agent with its own ENS name (`concierge.invoka.eth`) finds a service on ENS,
checks the 402 payment request against the service's ENS records, and signs a USDC payment. No wallet pop-up and no gas.
People sign in with their wallet only so their analyses are kept under their address.

Any service can be published this way. The first ones analyse GC-MS data (`.mzML` files) for phytochemistry.

| ENS name | What it does | Files | Price |
| --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | Finds and integrates peaks; returns a peak table (retention time, area %) | 1 | 0.50 USDC |
| `gcms-identify.invoka.eth` | Peaks + compound identification against the MoNA spectral library | 1 | 1.00 USDC |
| `gcms-compare.invoka.eth` | Compares runs: alignment, TIC correlation, matched peaks, PCA, similarity verdict | 2–10 | 1.00 USDC |


## Sponsor integrations: Uniswap

The buyer agent (`concierge.labagents.eth`) pays services with x402 in USDC on Base Sepolia. When it is short of the token a service asks for, it **buys exactly the missing amount on Uniswap v3 with ETH, then pays**. Uniswap is part of the payment path, not a side quote.

1. The service answers HTTP 402. The agent checks the request against the service's ENS records ([route.ts#L112](web/src/app/api/run/route.ts#L112)).
2. [`fundPayment`](web/src/lib/swap.ts#L86) reads the agent's balance of the requested token and decides how much to buy ([`amountToBuy`](web/src/lib/sponsor-chain.ts#L144)).
3. [`bestExactOutputQuote`](web/src/lib/sponsor-chain.ts#L65) gets a QuoterV2 exact-output quote from every fee tier (0.01%, 0.05%, 0.3%, 1%) at one block, and takes the cheapest pool.
4. The quote plus 1% slippage must fit the agent's swap cap of 0.0003 ETH ([`maxEthIn`](web/src/lib/sponsor-chain.ts#L151), [cap check](web/src/lib/swap.ts#L123)).
5. One transaction to SwapRouter02: `multicall(deadline, [exactOutputSingle, refundETH])`, paid in ETH, with the agent as recipient ([`fundingSwapCall`](web/src/lib/sponsor-chain.ts#L159)). It is simulated right before it is sent ([swap.ts#L146](web/src/lib/swap.ts#L146)). The ETH actually spent is read from the pool's `Swap` event ([swap.ts#L169](web/src/lib/swap.ts#L169)).
6. Only then does the agent sign the x402 payment ([route.ts#L119](web/src/app/api/run/route.ts#L119)). The run's steps and receipt show the swap with a Basescan link ([page.tsx#L1034](web/src/app/page.tsx#L1034)). If any step fails, nothing is paid.

`AGENT_FUNDING=auto` (default) swaps only when the agent is short. `swap` buys the full price before every payment, for a repeatable demo. `off` never swaps. The [sponsors page](https://invoka-iota.vercel.app/sponsors) shows the mode, the live quote, and a recorded swap (`UNISWAP_SWAP_TX`) verified on chain ([`verifySwap`](web/src/lib/sponsor-chain.ts#L99)).

| Contract (Base Sepolia, 84532) | Address |
| --- | --- |
| UniswapV3Factory | `0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24` |
| QuoterV2 | `0xC5290058841028F1614F3A6F0F5816cAd0df5E27` |
| SwapRouter02 | `0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4` |
| WETH | `0x4200000000000000000000000000000000000006` |
| USDC (Circle, the x402 token) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

The addresses come from the [Uniswap v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments) page ([sponsor-chain.ts#L24](web/src/lib/sponsor-chain.ts#L24)). To check the integration without sending anything, run `cd web && node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/uniswap-check.mjs`. It tests the rules, takes a live quote, simulates the exact swap with `eth_call`, and checks the guards. Add `--send` for one real test swap, with no x402 payment. Developer feedback is in [FEEDBACK.md](FEEDBACK.md).

## How it works

```
                 ENS (Sepolia, ENSv2)
   invoka.eth                    xyz.invoka.services = gcms-profile,gcms-identify,gcms-compare
   ├─ gcms-profile.invoka.eth    description, agent-context, agent-endpoint[mcp], code hash, reports URL …
   ├─ gcms-identify.invoka.eth   …
   └─ gcms-compare.invoka.eth    …
          ▲  publish (ens/)                     │ read
          │                                     ▼
   ┌──────┴───────┐   run + reports   ┌──────────────────────────┐
   │  api/        │◄──────────────────┤ web/  (people)           │
   │  FastAPI     │                   │ ens/ MCP server (agents) │
   │  + /mcp      │                   └──────────────────────────┘
   └──────────────┘
```

1. **Publish.** The API knows its services and builds their ENS records (`GET /ens/records`).
   `ens/` writes them on the parent name's resolver, only the records that changed (batched in multicall transactions).
2. **Find.** A client reads `xyz.invoka.services` on the parent name to list services, then reads each service's records.
3. **Check.** Before using a service, the client reads its track record (`xyz.invoka.reports`: past runs with input and result hashes)
   and compares the code hash on ENS (`xyz.invoka.code`) with the one the endpoint reports. A mismatch means the service changed its code without updating its name.
4. **Pay (x402).** The buyer agent calls the run URL. A paid service answers **HTTP 402** with a `PAYMENT-REQUIRED` header:
   amount, token, network and the address to pay. The agent pays only if that matches the service's ENS records
   (`addr`, `xyz.invoka.price`, `xyz.invoka.payment`) and its own spending limit. It then signs an EIP-3009 USDC
   authorization and retries with a `PAYMENT-SIGNATURE` header.
5. **Run.** The service verifies the payment with the x402 facilitator, runs the analysis, and only then settles the payment
   on chain (Base Sepolia); a failed run costs nothing. The reply carries a `PAYMENT-RESPONSE` header with the transaction.
   Every run produces a report: payment, input file hashes, code hash, parameters, result hash and a summary.
   The report becomes part of the track record.

ENS names and records live on **Ethereum Sepolia**; payments settle on **Base Sepolia** (Circle test USDC
`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) through the public facilitator `https://x402.org/facilitator`.

## ENS records of a service

| Key | Example value | Used by |
| --- | --- | --- |
| `description` | Detects and integrates chromatographic peaks… | people, search |
| `url` | `https://api…/services/gcms-profile` | people |
| `agent-context` | What it does, inputs, how to call it (plain text for an LLM) | AI agents ([ENSIP-26](https://docs.ens.domains/ensip/26), draft) |
| `agent-endpoint[mcp]` | `https://api…/mcp` | AI agents (ENSIP-26, draft) |
| `agent-endpoint[web]` | `https://api…/services/gcms-profile` (JSON manifest) | apps, agents |
| `xyz.invoka.service` | `{"v":1,"input":"mzML","files":"1","run":"https://api…/run-from-urls"}` | clients |
| `xyz.invoka.code` | SHA-256 of the analysis code | verification |
| `xyz.invoka.reports` | `https://api…/services/gcms-profile/reports` | track record |
| `xyz.invoka.price` | `0.50 USDC` | payment |
| `xyz.invoka.payment` | `{"protocol":"x402","network":"eip155:84532","chain":84532,"token":"0x036C…CF7e","symbol":"USDC","decimals":6}` | payment |
| `addr` (ETH address) | the address that receives payments (services) or pays them (the buyer agent) | payment |

The parent name holds `description`, `url`, `agent-endpoint[mcp]` and `xyz.invoka.services` (the list of services).

All records are written on the parent's **Permissioned Resolver** (ENSv2). That resolver can hold records for subnames that are not registered as tokens, so adding a service needs no registration, only records.

## Live on Sepolia

The services are published on the test name **`labagents.eth`** while `invoka.eth` is being registered. Same code and records; only the parent name differs.

| | |
| --- | --- |
| Parent name | [`labagents.eth`](https://sepolia.app.ens.domains/labagents.eth) |
| Services | `gcms-profile.labagents.eth`, `gcms-identify.labagents.eth`, `gcms-compare.labagents.eth` |
| Resolver (ENSv2 Permissioned Resolver) | [`0xb04b17f17A9ea5F0dF3AAf03F56210889262BB5A`](https://sepolia.etherscan.io/address/0xb04b17f17A9ea5F0dF3AAf03F56210889262BB5A) (its transactions are the record writes) |

Checked on December 3, 2026:

- The three subnames resolve through the ENS Universal Resolver with all their records, although only the parent name is registered. Records-only subnames work in ENSv2.
- `describe` reads the track record from the `xyz.invoka.reports` URL and confirms the running code matches the hash on ENS.
- A second `publish-records --dry-run` finds 0 records to write.

The existing records point to `http://localhost:8000`. The [ENS handoff](docs/deployment.md#ens-handoff) covers the owner-signed update for the public profile demo.

## Repository layout

```
api/   Python (FastAPI). GC-MS analysis, services, reports, ENS record builder, MCP endpoint at /mcp
web/   Next.js. Lists services from ENS, shows their records and track record, runs them with uploads
ens/   TypeScript (viem). Publishes records to ENS; CLI and MCP server that find and call services by name
docs/  agents.md: how AI agents use this
```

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

Open http://localhost:3000. Before the records are on ENS, the app shows the records the API *would* publish, marked "not on ENS yet". After publishing it reads them from ENS.

## Sign in, and let the agent pay (web app)

1. Set `PAYEE_ADDRESS` in `api/.env` (receives USDC) and `BUYER_AGENT_ADDRESS` (the buyer agent's public address).
   Restart the API and run `pnpm publish-records` in `ens/`: that publishes prices, payment records and `addr` records,
   and the buyer agent's own name `concierge.<parent>`. Without `PAYEE_ADDRESS`, runs are free.
2. In `web/.env`: `SESSION_SECRET` (long random string) and `AGENT_PRIVATE_KEY` (the buyer agent's key; server-side only).
   `AGENT_MAX_PER_RUN` caps each payment (default 2.00 USDC).
3. Fund the buyer agent's address with Base Sepolia USDC from https://faucet.circle.com. It needs no ETH: the facilitator pays gas.
4. In the app: **Connect wallet** and **Sign in** (a signed message, no gas). This only identifies you;
   **My analyses** lists every run done for your address.
5. Ask the agent, or pick a service, add the `.mzML` file(s) and click **Run · agent pays …**.
   The timeline shows each step: found on ENS → HTTP 402 → checked against ENS → signed → settled (Basescan link).

## AI-written report

After each run, an AI model writes a plain-language report (summary, what was analysed, findings, limits, next steps) from the run's results and the user's question ("What do you want to learn?"). It only sees the results summary, never the raw file, and is told not to invent compounds or numbers.

Any OpenAI-compatible chat API works, including free tiers. Set in `api/.env`:

```bash
AI_API_URL=https://generativelanguage.googleapis.com/v1beta/openai   # Gemini; or Groq, OpenRouter, Ollama…
AI_API_KEY=your-key
AI_MODEL=a-model-name-from-that-provider
```

Restart the API after changing it. The report is written once per run, stored next to the data report with its own SHA-256 hash, and returned on later calls without calling the model again. Without `AI_API_KEY` the app still works; the AI report panel says it is not configured.

Docker: `cd api && docker compose up --build` (reports are kept in a volume).

Tests: `cd api && .venv/bin/python -m pytest`.

Set the same `ENS_PARENT_NAME` in `api/.env`, `ens/.env` and `web/.env.local`.

## Chat agent (web app)

In the web app, the user says what they want to learn ("what compounds are in my oil?"). The agent then:

1. reads the services from ENS (`find_services`): description, `agent-context`, price, file count;
2. picks the service itself (`choose_service`) and fills in the order: service, question, settings;
3. tells the user which files to add and the price.

The user approves each run with the Run button; the buyer agent then pays with x402. After the run, the user can ask
the agent about the results (`read_results`).

The agent runs in the web server ([web/src/lib/agent.ts](web/src/lib/agent.ts)) and uses the same
OpenAI-compatible settings as the AI report. Set them in `web/.env`:

```bash
AI_API_URL=https://generativelanguage.googleapis.com/v1beta/openai
AI_API_KEY=...
AI_MODEL=...   # a model that supports tool calling
```

## Publish the services on ENS (Sepolia)

1. Get Sepolia ETH from any public faucet.
2. Register the parent name (for example `invoka.eth`) at https://sepolia.app.ens.domains.
3. Configure `ens/`:
   ```bash
   cd ens
   pnpm install
   cp .env.example .env   # set ENS_PARENT_NAME, API_URL and PRIVATE_KEY (with or without 0x)
   ```
   The API's `PUBLIC_URL` must be its public address, because that is what goes into the records.
4. If the name has no Permissioned Resolver that your wallet controls:
   `pnpm setup-resolver`. This deploys one through the ENS VerifiableFactory and sets it on the name.
5. Check, then write:
   ```bash
   pnpm publish-records --dry-run   # lists the records that differ from ENS
   pnpm publish-records             # writes them (multicall), then reads them back through ENS
   ```
6. Check from the outside:
   ```bash
   pnpm run find-services                    # services under the parent name
   pnpm describe gcms-profile.invoka.eth     # records + track record + code check
   pnpm run-service gcms-profile.invoka.eth https://example.org/sample.mzML
   ```
   Use `pnpm run find-services`: plain `pnpm find` is a pnpm built-in (package search).

Run `pnpm publish-records` again whenever the API changes (new service, new URL, new code). It only writes what changed.

## Use it from an AI agent

Two ways, both in [docs/agents.md](docs/agents.md):

- **Directory MCP server (`ens/`).** It finds services by ENS name, checks them and runs them. The agent needs no service URL:
  ```bash
  claude mcp add invoka -- pnpm --dir /path/to/invoka/ens mcp
  ```
  Tools: `find_services`, `describe_service`, `run_service`.
- **Service MCP endpoint (`api/`).** It is the URL in a service's `agent-endpoint[mcp]` record:
  ```bash
  claude mcp add --transport http gcms https://<api-host>/mcp
  ```
  Tools: `list_services`, `quote`, `run_service`, `get_reports`, `get_report`, `ai_report`.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/services` | All service manifests |
| GET | `/services/{label}` | One manifest (`agent-endpoint[web]`) |
| POST | `/services/{label}/run` | Run with uploaded files (multipart `files`, `noise_threshold_percent`, `goal`, `user`) → report + result. x402 when paid |
| POST | `/services/{label}/run-from-urls` | Run with `{"file_urls": [...], "goal": "...", "user": "0x…"}` → report (add `"include_result": true` for the full result). x402 when paid |
| GET | `/services/{label}/quote` | Price and the x402 requirements (`payment` is null when free) |
| GET | `/users/{address}/reports` | Every run done for a signed-in user |
| GET | `/services/{label}/reports` | Track record: run count and recent reports |
| GET | `/reports/{id}` · `/reports/{id}/result` | One report and its full result |
| POST · GET | `/reports/{id}/ai-report` | Write (once) or read the AI report of a run |
| GET | `/ens/records` | The records to publish on ENS |
| POST | `/mcp` | MCP (streamable HTTP) |
| GET | `/healthcheck` | Health |

Paid runs follow **x402 v2**. Without a `PAYMENT-SIGNATURE` header the reply is **HTTP 402** with a `PAYMENT-REQUIRED`
header (base64 JSON: `x402Version`, `resource`, `accepts: [{scheme: "exact", network: "eip155:84532", amount, asset, payTo, extra}]`);
the same object is in the body. `/run` answers 402 even with no files, so an agent can learn the price before uploading.
A paid reply carries `PAYMENT-RESPONSE` (base64 JSON with the settlement `transaction`). The same signature cannot pay twice.

## Add a new service

1. Add a `Service(...)` entry in `api/app/services.py` (label, title, description, file counts, price) and, if needed, its analysis code.
2. Restart the API and run `pnpm publish-records` in `ens/`. The new subname, its records and the updated service list go on ENS.

## Status and known limits

- Services are records-only subnames (confirmed working on Sepolia). They are not tokens, so nobody else can own a service name under our parent.
  Letting other teams own their own service names would use a UserRegistry (`setSubregistry` + `register`); the records stay the same.
- `agent-context` and `agent-endpoint[...]` follow ENSIP-26, which is still a draft.
- Reports are stored as files on the API host. They prove what the service *says* it ran (hashes), not who ran it. Signing reports and recording them on chain is the next step.
- `run-from-urls` downloads any public URL it is given. Before a public deployment, limit file size (`MAX_DOWNLOAD_MB`) and block private network addresses.
- Payments are a plain ERC-20 transfer, checked after the fact. There is no escrow or refund: if a service takes the money and fails, the payment can be retried but not returned. Payments are tracked as files on the API host.

## Publishing under another parent name

The parent name is not hard-coded. To publish the same services under another name (a test name, or your own lab's name):

- Set `ENS_PARENT_NAME` in `api/.env`, `ens/.env` and `web/.env.local`.
- Run `pnpm publish-records` in `ens/` with the wallet that owns that name.

The record key prefix `xyz.invoka` is defined as `RECORD_PREFIX` in `api/app/services.py`, `ens/src/config.ts` and `web/src/lib/ens.ts`. Keep those three in sync if it ever changes.
