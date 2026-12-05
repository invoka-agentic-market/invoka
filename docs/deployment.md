# Invoka on Vercel

The Vercel project `invoka` (team `bons-projects-59feb55b`, linked in `.vercel/project.json`) deploys `web/` (Next.js) and `api/` (FastAPI) together using Vercel Services. Run deployment commands from the repository root. The Next.js service receives the FastAPI binding as `API_URL`. Public ingress sends `/healthcheck`, `/services`, `/reports`, `/ens/records` and `/mcp` to Python. Next.js owns `/` and `/api/*`. Production is [invoka-iota.vercel.app](https://invoka-iota.vercel.app); [Transparency](https://invoka-iota.vercel.app/transparency) and the [evidence JSON](https://invoka-iota.vercel.app/api/transparency) show the sponsor status. The project has no Git integration: deploy with the linked CLI and record the commit you deployed.

The Python dependencies Vercel installs are the `dependencies` in `api/pyproject.toml` (numpy, scipy, openpyxl…). A module the code imports but the file does not list crashes every Python route with HTTP 500: check `/healthcheck` after each deploy.

## Paid mode and demo mode

- **Paid mode (default).** Every service on ENS can be run and is paid with x402 by the buyer agent: the house agent `concierge.invoka.eth` (`AGENT_PRIVATE_KEY`), or the user's own agent with `USER_AGENTS=1`. The agent runs its four checks against ENS before it signs (see [reference.md](reference.md#how-it-works)), so the live site must run the code whose hash is on ENS. A paid run reads the signed-in user's uploads from private Blob storage: `.mzML`/`.mzML.gz` up to 100 MB for the GC-MS services, CSV, TSV or Excel (`.xlsx`) up to 10 MB for `ld50-fit`. Only the run's owner can read its content; anyone can read its hashes and payment ([reference.md](reference.md#api)).
- **Demo mode (`INVOKA_DEMO_ONLY=1`, opt-in, also on Vercel).** Only the bundled synthetic mzML sample runs, free: `POST /services/gcms-profile/run-demo` and the MCP tool `run_demo`. `run`, `run-from-urls` and `run-input` answer 403. The report includes the input hash, analysis code hash, result hash and two integrated peaks near 1.5 and 3.5 minutes. Repeat requests for the same fixture, service, code and parameters reuse the stored report.

## Private uploads

1. Sign in with a Sepolia wallet using the signed message prompt. The browser requests a token bound to one private Blob path and one file size. It sends the file directly to Blob.
2. Next.js calls the private FastAPI analysis route over the service binding. FastAPI reads the upload from the linked store, checks the XML and spectral sizes, and runs the analysis.
3. FastAPI saves the result, then the report, under the same analysis ID. Failed requests can retry that ID after the upload. Next.js reads both through wallet-scoped routes. **My reports** shows the latest 20 completed reports. Opening a report adds its ID to the page URL for refreshing or reopening with the same wallet.

Limits: one .mzML or .mzML.gz file up to 24 MiB (96 MiB when expanded), five uploads per wallet per UTC day. The token expires after ten minutes; source files and upload records expire after seven days. Completed reports and result JSON remain private. Store keys include the deployment environment and the authenticated wallet address.

| Route | Owner |
| --- | --- |
| `GET/POST /api/analyses` | Next.js lists completed reports and issues a scoped upload token |
| `GET/POST /api/analyses/{id}` | Next.js reads the saved report or requests analysis for a wallet-owned upload |
| `GET /api/analyses/{id}/result` | Next.js streams the private result or downloads it with `?download=1` |
| `POST /internal/analyses/{wallet}/{id}` | FastAPI worker requires the shared server credential and resolves fixed paths in the linked Blob store |

**Blob credentials.** Reading and writing the store works with the project's connected store alone (`BLOB_STORE_ID` and Vercel's OIDC token). Issuing the browser's upload token does not: `generateClientTokenFromReadWriteToken` signs it with a read-write token, so private uploads need `BLOB_READ_WRITE_TOKEN` (Vercel → Storage → the store → `.env.local` tab). The worker also needs `SESSION_SECRET` and `INVOKA_INTERNAL_API_SECRET`.

## Environment

| Setting | Where it comes from |
| --- | --- |
| `ENS_PARENT_NAME=invoka.eth`, `ENS_CHAIN=sepolia` | Set for Preview and Production |
| `API_URL` | Vercel injects the service binding into Next.js |
| `PUBLIC_URL` | Optional canonical origin override. By default use the Vercel preview URL or production domain |
| `BLOB_STORE_ID`, `VERCEL_OIDC_TOKEN` | Private Blob connection with Vercel OIDC: reports, results and user agents' encrypted keys |
| `BLOB_READ_WRITE_TOKEN` | Needed for private uploads: it signs the browser's one-file upload token (see [Private uploads](#private-uploads)) |
| `INVOKA_DEMO_ONLY=1` | Optional demo mode in both apps: bundled sample only, no payments. Off unless set, also on Vercel |
| `AI_API_URL`, `AI_API_KEY`, `AI_MODEL` | Configure a supported OpenAI-compatible provider for chat and AI reports. Keep the API key in Vercel secrets |
| `NEBIUS_API_URL`, `NEBIUS_API_KEY`, `NEBIUS_MODEL` | Optional Deep reasoning mode for the signed-in chat. Use a tool-capable model from Nebius Token Factory and keep the key server-side |
| `RPC_URL` | Shared Ethereum Sepolia endpoint for ENS reads and wallet verification. Base Sepolia continues to use its own setting |
| `SESSION_SECRET`, `INVOKA_INTERNAL_API_SECRET` | Server-side secrets. The first signs wallet sessions. The second authenticates Next.js to FastAPI: AI-report requests, and reading a paid run's content (owner, question, summary, result), which the API otherwise keeps private |
| `BASE_SEPOLIA_RPC_URL` | Optional server RPC for live Uniswap quotes and ParticleCS evidence. Public fallbacks are built in |
| `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX`, `BLOXCHAIN_REJECTED_TX`, `BLOXCHAIN_SELF_APPROVAL_TX`, `BLOXCHAIN_APPROVAL_TX` | Optional public Base Sepolia addresses and transaction hashes from `web/deployments/bloxchain-base-sepolia.json`. The last two are optional and add the agent's rejected self-approval and the owner's approval and payout to the card |
| `BLOXCHAIN_BROADCASTER_KEY` | Sensitive, server-only. The governed account's broadcaster test key, from the git-ignored `web/.env.bloxchain`. `/approvals` uses it to relay the approvals and cancels the owner signs in the browser. It can only relay what the owner signed. Without it the page is read-only |
| `AGENT_TOPUP`, `AGENT_TOPUP_BELOW_ETH` | Optional. `bloxchain` lets the buyer agent file a top-up request on `BLOXCHAIN_DEMO_ACCOUNT` when it holds less than the threshold (default 0.0006 ETH) after a paid run. Off by default; never fails a run |
| `AGENT_FUNDING` | `auto` (default) swaps on Uniswap only when the buyer agent is short of USDC, `swap` buys the full price before every payment, `off` never swaps. Use `swap` only when the agent holds Base Sepolia ETH |
| `AGENT_MAX_SWAP_ETH` | Optional. The most ETH one Uniswap funding swap may spend, slippage included (default `0.001`, about 3 test USDC). The Bloxchain top-up stays 0.0003 ETH |
| `UNISWAP_SWAP_TX` | Optional public Base Sepolia hash of a real agent swap, shown on `/transparency` and on the run page's agent card. The recorded one is in `web/deployments/uniswap-base-sepolia.json` |
| `UNISWAP_API_KEY` | Optional Uniswap Trading API key from developers.uniswap.org. Adds a Trading API quote next to each swap and on `/transparency`. Keep it server-side |
| `AGENT_ENS_UPDATES=1` | Lets the buyer agent write `xyz.invoka.last-purchase` on its own ENS name after a settled payment. It needs Sepolia ETH for gas |
| `USER_AGENTS=1` | Optional. Lets signed-in users create their own buyer agent, `<label>.agents.invoka.eth` (see [ens-agents.md](ens-agents.md#per-user-agents)). Unset: everyone uses the house agent, exactly as before. Needs the next two settings and the private Blob store |
| `AGENT_KEYS_SECRET` | Secret, at least 32 characters (for example `openssl rand -base64 32`). Encrypts the user agents' keys. A separate value per environment limits a leak to one place. Never change or lose it while agents hold funds: their keys could no longer be read |
| `ENS_REGISTRAR_KEY` | Secret. The registrar hot wallet `0x2E6d4c5a0E9dc97283Fb76686cF0aF4caF4290DC` on Sepolia. It may only register names under `agents.invoka.eth` and `market.invoka.eth`, and set the market's roster. Keep it funded with a little SepoliaETH (it stops below 0.0003) |
| `SELLER_LISTING=1` | Optional. Opens `/market` listing for signed-in sellers (`<label>.market.invoka.eth`). Uses `ENS_REGISTRAR_KEY`. Limits: `MARKET_MAX_PRICE` (default 5.00 USDC), `MARKET_MAX_PER_WALLET` (default 3). See [market.md](market.md) |
| `EXAMPLE_SELLER_PAYEE`, `EXAMPLE_SELLER_PRICE` | The example third-party seller at `/api/examples/ens-profile`: the wallet it asks to be paid (an address, no key) and its price (default 0.05). Without a payee it answers 503 |
| `ETHEREUM_RPC_URL`, `BASE_RPC_URL`, `SEPOLIA_RPC_URL`, `BASE_SEPOLIA_RPC_URL` | API only, optional. RPCs `explain-tx` reads transactions from; public RPCs are used when unset. `TX_RPC_TIMEOUT_SECONDS` (default 10); `TX_SIGNATURE_LOOKUP`, `TX_ENS_NAMES`, `TX_AI_SUMMARY` (default 1, `0` turns one off) |
| `USER_AGENT_MAX_CAP` | Optional. Highest limit per run for a user's agent, in USDC (default `2.00`) |
| `PUBCHEM_LOOKUPS` | API only. On by default. `gcms-identify` looks up library matches in PubChem (CID, formula, structure) and searches exact-mass candidates for unmatched peaks of high-resolution runs. Sends only compound names, InChIKeys and masses. `0` turns it off. A PubChem failure never fails a run |
| `FACILITATOR_FALLBACK_URLS` | API only. Comma-separated x402 facilitators tried after the main one. Default `https://facilitator.payai.network` |
| `LIBRARY_MIN_SCORE` | API only. `gcms-identify` reports a compound only when its library match score (0 to 1000, like NIST) is at least this. Default `700` |
| `MONA_ONLINE=1` | API only, optional. Also asks MoNA's online search about peaks the local library could not name. Off by default because MoNA can be slow or down; a MoNA failure never fails a run |

Upload credentials to Vercel Preview and Production as sensitive variables. The production origin, backend binding and storage credentials come from the existing Vercel project configuration. The ENS signer stays in the owner’s local environment, and local ports and filesystem paths apply only to local runs.

For a local rehearsal, run the API with `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=invoka.eth PUBLIC_URL=http://127.0.0.1:8000 .venv/bin/uvicorn app.main:app --port 8000` from `api/`. From `web/`, run `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=invoka.eth API_URL=http://127.0.0.1:8000 PUBLIC_URL=http://127.0.0.1:8000 pnpm dev`. Local demo reports go under `REPORTS_DIR/demo/`.

## Deploy and verify

1. Run the repository checks in [AGENTS.md](../AGENTS.md). Run `vercel link` from the repo root if the CLI is unlinked, and check the team and project before you deploy.
2. `vercel deploy` (Preview) or `vercel deploy --prod`, and wait for Ready.
3. Check `/healthcheck` (Python) and `/api/health`, then `/services`: every service on ENS should be listed.
4. Compare the code hash: `/ens/records` on the deployment must give the same `xyz.invoka.code` as ENS. If it differs, publish it (see [ENS handoff](#ens-handoff)); until then the buyer agent refuses to pay.
5. Run `pnpm --dir ens verify` against the deployment. Every check should pass except the buyer agent's last purchase before its first paid run.
6. Sign in with a Sepolia wallet and run one paid service from `/app`: the run steps show found on ENS → HTTP 402 → the four checks → signed → settled (Basescan link). Try the chat in Standard and, if configured, Deep reasoning.
7. With `USER_AGENTS=1`, create, fund and withdraw an agent with a fresh wallet. With `SELLER_LISTING=1`, list the example seller from a second wallet and pay it from another ([market.md](market.md)).
8. Upload a private mzML file; confirm reload, reopen and download work and that another wallet gets 404 for it.
   For a paid run, `curl <deployment>/reports/<id>` must show no `user` or `summary`, and `/reports/<id>/result` must answer 403.
9. Verify `/transparency` and `/api/transparency`: the Uniswap quote has a live block and pool, and ENS and ParticleCS states match [sponsor-demo.md](sponsor-demo.md).

## ENS handoff

The parent is `invoka.eth` (Sepolia, ENSv2), owned by `0x3bcb…3535`. Its resolver, the five services, the buyer agent, the subname registry, the ERC-8004 identities, the ENSIP-25/31 records, the agent's setter grant, `agents.invoka.eth` and `market.invoka.eth` are on chain; every transaction is in `ens/deployments/sepolia.json` and listed in [reference.md](reference.md#ensv2-agents-proof-for-judges). Production must run with `ENS_PARENT_NAME=invoka.eth` so that `/ens/records` matches the chain.

`xyz.invoka.code` changes whenever a hashed file in `api/app` changes (see [ens-agents.md](ens-agents.md#code-hash)). Publish from the records of the deployed code: either the deployed API, or a local API run of the same commit with the public URLs.

```bash
# from the deployed API
API_URL=https://invoka-iota.vercel.app pnpm --dir ens publish-records --dry-run
# or from a local run of the deployed commit (api/):
#   WEB_URL=https://invoka-iota.vercel.app PUBLIC_URL=https://invoka-iota.vercel.app ENS_PARENT_NAME=invoka.eth \
#   REPORTS_DIR=/tmp/invoka-publish .venv/bin/uvicorn app.main:app --port 18400
#   API_URL=http://localhost:18400 pnpm --dir ens publish-records --dry-run
# then, as the owner: publish-records, and for a new service also subnames, erc8004 and standards --send; then verify
```

Check the full draft at `/ens/records` before signing: every URL must be the production origin, not localhost (`WEB_URL` sets the buyer agent's web link). Then `pnpm --dir ens describe gcms-profile.invoka.eth` should report `code_matches_ens: true`, and `pnpm --dir ens check-service gcms-profile.invoka.eth` should pass all four checks.
