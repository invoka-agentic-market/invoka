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
Users sign in with their wallet and pay the service's ENS name in test USDC; the service checks the payment on chain before it runs.

Any service can be published this way. The first ones analyse GC-MS data (`.mzML` files) for phytochemistry.

| ENS name | What it does | Files | Price |
| --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | Finds and integrates peaks; returns a peak table (retention time, area %) | 1 | 0.50 USDC |
| `gcms-identify.invoka.eth` | Peaks + compound identification against the MoNA spectral library | 1 | 1.00 USDC |
| `gcms-compare.invoka.eth` | Compares runs: alignment, TIC correlation, matched peaks, PCA, similarity verdict | 2–10 | 1.00 USDC |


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
4. **Pay.** The user's wallet sends the price (`xyz.invoka.price`) in test USDC to the address on the service's ENS name (`addr`). Nobody else moves money: not the web app, not an AI agent.
5. **Run.** The client calls the run URL from the records with the payment transaction hash. The API reads the transaction from Sepolia and checks token, recipient, amount and payer; each payment is good for one run. Every run produces a report: payment, input file hashes, code hash, parameters, result hash and a summary. The report becomes part of the track record.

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
| `xyz.invoka.payment` | `{"chain":11155111,"token":"0x240b…14aa","symbol":"USDC","decimals":6}` | payment |
| `addr` (ETH address) | the wallet that receives payments | payment |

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

## Sign in and pay (web app)

1. Set `PAYEE_ADDRESS` in `api/.env` (the wallet that receives USDC), restart the API and run `pnpm publish-records` in `ens/`. That publishes the price and the `addr` record of every service. Without `PAYEE_ADDRESS`, runs are free.
2. Set `SESSION_SECRET` in `web/.env.local` to a long random string.
3. In the app: **Connect wallet** (MetaMask on Sepolia), then **Sign in** (a signed message, no gas).
4. **Get 100 test USDC** mints the Sepolia test USDC (`0x240b0316Df57887DBBE58b586508b19e633a14aa`, which anyone can mint).
5. Pick a service, add the `.mzML` file(s) and click **Pay … & run**. The wallet sends the price to the service's ENS address, the API checks the transaction and runs, and the report shows the payment with an Etherscan link.

If the run fails after paying, the payment is not used up: the button turns into **Retry (already paid)**.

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

The user approves the payment in their wallet; the agent never pays. After the run, the user can ask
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
| POST | `/services/{label}/run` | Run with uploaded files (multipart `files`, `noise_threshold_percent`, `payment_tx`, `payer`) → report + result |
| POST | `/services/{label}/run-from-urls` | Run with `{"file_urls": [...], "payment_tx": "0x…"}` → report (add `"include_result": true` for the full result) |
| GET | `/services/{label}/quote` | Price and where to pay (`payment` is null when free) |
| GET | `/services/{label}/reports` | Track record: run count and recent reports |
| GET | `/reports/{id}` · `/reports/{id}/result` | One report and its full result |
| POST · GET | `/reports/{id}/ai-report` | Write (once) or read the AI report of a run |
| GET | `/ens/records` | The records to publish on ENS |
| POST | `/mcp` | MCP (streamable HTTP) |
| GET | `/healthcheck` | Health |

A paid run without a valid `payment_tx` returns **HTTP 402** with what to pay: `{"detail": "...", "payment": {"chain_id", "token", "amount", "amount_units", "pay_to", "pay_to_ens"}}`.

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
