# Invoka on Vercel

The project `invoka-agentic-market` under `martelaxes-projects` deploys `web/` (Next.js) and `api/` (FastAPI) together using Vercel Services. Run deployment commands from the repository root. The Next.js service receives the FastAPI binding as `API_URL`. Public ingress sends `/healthcheck`, `/services`, `/reports`, `/ens/records` and `/mcp` to Python. Next.js owns `/` and `/api/*`.

## Current release

| Item | Verified on December 3, 2026 |
| --- | --- |
| Production | [invoka-iota.vercel.app](https://invoka-iota.vercel.app) |
| Protected Preview | [Preview deployment](https://invoka-agentic-market-2xc7ir6e1-martelaxes-projects.vercel.app) |
| Deployed source | `d9b08fb` on `master` |
| Production deployment ID | `dpl_ERgR1Y3AWbe3qhBm2KUNB2xyjqTm` |
| Synthetic result | [Report b183e75b5129ab7d](https://invoka-iota.vercel.app/reports/b183e75b5129ab7d) |
| Sponsor evidence | [Transparency](https://invoka-iota.vercel.app/transparency) · [Evidence JSON](https://invoka-iota.vercel.app/api/transparency) |

Preview and Production passed the homepage check for **Analyze my sample** and wallet connection. The sponsor integration status is linked inside **Try the public sample**. The public sample, API health, and live Uniswap quote also passed.

The preceding AI release verified signed-in private upload, Gemini service selection and report generation, and Nebius Deep reasoning with a 404 for a second wallet. The private analysis release verified two distinct uploads, reopening after refresh, and private downloads, including a 5,206,622-byte input.

For a rollback to the preceding release, use `dpl_9L1U4xzEuZdMg1EE3egLcXrek2Xr` (source `b31b0b5`). Deployments currently use manual source uploads or the linked CLI. The Vercel project has no Git integration.

## Demo mode

- The public catalog serves `gcms-profile.invoka.eth`. The body-free HTTP endpoint `POST /services/gcms-profile/run-demo` and MCP tool `run_demo` analyze a bundled synthetic mzML sample. The report includes the input hash, analysis code hash, result hash and two integrated peaks near 1.5 and 3.5 minutes.
- The public FastAPI upload and external URL routes return 403. The hosted private sample flow uses the wallet-authenticated Next.js routes described below. The local paid workflow continues to use the existing local routes.
- The first request computes the sample and stores the report and result together in the private `invoka-demo-reports` Blob store. Repeat requests for the same fixture, service, code and parameters reuse the report. The count in the directory measures saved reports. Preview and Production use distinct keys. The API serves the report and result JSON through `/reports/<id>` and `/reports/<id>/result`.
- The browser shows whether the service records came from ENS or the API's draft. The code comparison checks the advertised analysis hash against the published record.

## Private sample pilot

1. Sign in with a Sepolia wallet using the signed message prompt. The browser requests a token bound to one private Blob path and one file size. It sends the file directly to Blob.
2. Next.js calls the private FastAPI analysis route over the service binding. FastAPI reads the upload from the linked store, checks the XML and spectral sizes, and uses the existing GC-MS peak profile engine.
3. FastAPI saves the result, then the report, under the same analysis ID. Failed requests can retry that ID after the upload. Next.js reads both through wallet-scoped routes. **My reports** shows the latest 20 completed reports. Opening a report adds its ID to the page URL for refreshing or reopening with the same wallet.

The free pilot accepts one .mzML or .mzML.gz file up to 24 MiB, 96 MiB when expanded, and 60,000 spectra. The token expires after ten minutes and source files and upload records expire after seven days. Completed reports and result JSON remain private. Store keys include the deployment environment and the authenticated wallet address. Private jobs use their own namespace so the public sample, catalog and MCP retain their existing reports.

| Route | Owner |
| --- | --- |
| `GET/POST /api/analyses` | Next.js lists completed reports and issues a scoped upload token |
| `GET/POST /api/analyses/{id}` | Next.js reads the saved report or requests analysis for a wallet-owned upload |
| `GET /api/analyses/{id}/result` | Next.js streams the private result or downloads it with `?download=1` |
| `POST /internal/analyses/{wallet}/{id}` | FastAPI worker requires the shared server credential and resolves fixed paths in the linked Blob store |

Use `BLOB_READ_WRITE_TOKEN` for the upload-token issuer, alongside the existing `SESSION_SECRET` and `INVOKA_INTERNAL_API_SECRET`. The current setup uses the project-linked private Blob store. Paid checkout, governed settlement and AI provider credentials are separate from this free analysis flow.

## Environment

| Setting | Where it comes from |
| --- | --- |
| `ENS_PARENT_NAME=invoka.eth`, `ENS_CHAIN=sepolia` | Set for Preview and Production |
| `API_URL` | Vercel injects the service binding into Next.js |
| `PUBLIC_URL` | Optional canonical origin override. By default use the Vercel preview URL or production domain |
| `BLOB_STORE_ID`, `VERCEL_OIDC_TOKEN` | Private Blob connection with Vercel OIDC |
| `INVOKA_DEMO_ONLY=1` | Enable demo mode in both apps outside Vercel. Vercel also enables it automatically |
| `AI_API_URL`, `AI_API_KEY`, `AI_MODEL` | Configure a supported OpenAI-compatible provider for chat and AI reports. Keep the API key in Vercel secrets |
| `NEBIUS_API_URL`, `NEBIUS_API_KEY`, `NEBIUS_MODEL` | Optional Deep reasoning mode for the signed-in chat. Use a tool-capable model from Nebius Token Factory and keep the key server-side |
| `RPC_URL` | Shared Ethereum Sepolia endpoint for ENS reads and wallet verification. Base Sepolia continues to use its own setting |
| `SESSION_SECRET`, `INVOKA_INTERNAL_API_SECRET` | Server-side secrets. The first signs wallet sessions. The second authenticates AI-report requests from Next.js to FastAPI |
| `BASE_SEPOLIA_RPC_URL` | Optional server RPC for live Uniswap quotes and ParticleCS evidence. Public fallbacks are built in |
| `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX`, `BLOXCHAIN_REJECTED_TX`, `BLOXCHAIN_SELF_APPROVAL_TX`, `BLOXCHAIN_APPROVAL_TX` | Optional public Base Sepolia addresses and transaction hashes from `web/deployments/bloxchain-base-sepolia.json`. The last two are optional and add the agent's rejected self-approval and the owner's approval and payout to the card |
| `BLOXCHAIN_BROADCASTER_KEY` | Sensitive, server-only. The governed account's broadcaster test key, from the git-ignored `web/.env.bloxchain`. `/approvals` uses it to relay the approvals and cancels the owner signs in the browser. It can only relay what the owner signed. Without it the page is read-only |
| `AGENT_TOPUP`, `AGENT_TOPUP_BELOW_ETH` | Optional. `bloxchain` lets the buyer agent file a top-up request on `BLOXCHAIN_DEMO_ACCOUNT` when it holds less than the threshold (default 0.0006 ETH) after a paid run. Off by default; never fails a run |
| `AGENT_FUNDING` | `auto` (default) swaps on Uniswap only when the buyer agent is short of USDC, `swap` buys the full price before every payment, `off` never swaps. Use `swap` only when the agent holds Base Sepolia ETH |
| `UNISWAP_SWAP_TX` | Optional public Base Sepolia hash of a real agent swap, shown on `/transparency` and on the run page's agent card. The recorded one is in `web/deployments/uniswap-base-sepolia.json` |
| `UNISWAP_API_KEY` | Optional Uniswap Trading API key from developers.uniswap.org. Adds a Trading API quote next to each swap and on `/transparency`. Keep it server-side |
| `AGENT_ENS_UPDATES=1` | Lets the buyer agent write `xyz.invoka.last-purchase` on its own ENS name after a settled payment. It needs Sepolia ETH for gas |
| `USER_AGENTS=1` | Optional. Lets signed-in users create their own buyer agent, `<label>.agents.invoka.eth` (see [ens-agents.md](ens-agents.md#per-user-agents)). Unset: everyone uses the house agent, exactly as before. Needs the next two settings and the private Blob store |
| `AGENT_KEYS_SECRET` | Secret, at least 32 characters (for example `openssl rand -base64 32`). Encrypts the user agents' keys. Use its own value per environment and never change it while agents hold funds: their keys could no longer be read |
| `ENS_REGISTRAR_KEY` | Secret. The registrar hot wallet `0x2E6d4c5a0E9dc97283Fb76686cF0aF4caF4290DC` on Sepolia. It may only register names under `agents.invoka.eth`. Keep it funded with a little SepoliaETH (it stops below 0.0003) |
| `USER_AGENT_MAX_CAP` | Optional. Highest limit per run for a user's agent, in USDC (default `2.00`) |
| `PUBCHEM_LOOKUPS` | API only. On by default. `gcms-identify` looks up library matches in PubChem (CID, formula, structure) and searches exact-mass candidates for unmatched peaks of high-resolution runs. Sends only compound names, InChIKeys and masses. `0` turns it off. A PubChem failure never fails a run |
| `FACILITATOR_FALLBACK_URLS` | API only. Comma-separated x402 facilitators tried after the main one. Default `https://facilitator.payai.network` |
| `LIBRARY_MIN_SCORE` | API only. `gcms-identify` reports a compound only when its library match score (0 to 1000, like NIST) is at least this. Default `700` |
| `MONA_ONLINE=1` | API only, optional. Also asks MoNA's online search about peaks the local library could not name. Off by default because MoNA can be slow or down; a MoNA failure never fails a run |

Upload credentials to Vercel Preview and Production as sensitive variables. The production origin, backend binding and storage credentials come from the existing Vercel project configuration. The ENS signer stays in the owner’s local environment, and local ports and filesystem paths apply only to local runs.

For a local rehearsal, run the API with `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=invoka.eth PUBLIC_URL=http://127.0.0.1:8000 .venv/bin/uvicorn app.main:app --port 8000` from `api/`. From `web/`, run `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=invoka.eth API_URL=http://127.0.0.1:8000 PUBLIC_URL=http://127.0.0.1:8000 pnpm dev`. Local demo reports go under `REPORTS_DIR/demo/`.

## Deploy and verify

1. Run the repository checks in [AGENTS.md](../AGENTS.md). Run `vercel link --project invoka-agentic-market --scope martelaxes-projects` from the repo root if the CLI is unlinked. Verify the team and project before you send a deployment.
2. Run `vercel deploy` and wait for Ready. Verify the protected preview with an authenticated browser or `vercel curl`.
3. Check `/healthcheck` and `/api/health`. Open the directory, click **Run demo sample**, confirm the two peaks and open **Full result JSON**. Fetch the report after rerunning and confirm the ID and hash are stable.
4. Initialize an MCP Streamable HTTP session at `/mcp`, list tools, call `run_demo` and compare its report ID with the browser. Confirm direct POSTs to the upload and URL routes return 403 and the public catalog contains just the profile service.
5. Deploy the verified source via `vercel deploy --prod`. Repeat these checks on the production alias in a signed-out browser and record the deployment and commit. For a regression in production, use the prior working deployment in Vercel and rerun the same checks against the alias.
6. Verify `/transparency` and `/api/sponsors` on the same deployment. Check the Uniswap quote has a live block and a pool address. Compare ENS and ParticleCS states with the evidence described in [sponsor-demo.md](sponsor-demo.md).
7. Sign in with a Sepolia wallet and test Standard chat, the service pick and the AI report for the public sample. If Deep reasoning is configured, select it and ask a question from a private report. Verify the result uses the Nebius model and another wallet gets 404 for the same report context. A private question shares the peak summary with the selected model. Direct AI-report generation through the public Python route requires the server credential.
8. Run the private pilot in a signed-in browser with two different mzML files. Confirm distinct reports and peaks, reload and reopen a report, download JSON, and check that signed-out or different-wallet requests cannot read it. Use a fresh wallet for each smoke run so quota is isolated from users.

## ENS handoff

The parent is `invoka.eth` (Sepolia, ENSv2), owned by `0x3bcb…3535`. On December 5 its resolver, the records of the parent, the four services and the buyer agent, the subname registry, the ERC-8004 identities, the ENSIP-25/31 records, the agent's setter grant and `agents.invoka.eth` were published from a local API run with `ENS_PARENT_NAME=invoka.eth PUBLIC_URL=https://invoka-iota.vercel.app WEB_URL=https://invoka-iota.vercel.app` (every transaction is in `ens/deployments/sepolia.json`). Production must run with `ENS_PARENT_NAME=invoka.eth` so that `/ens/records` matches the chain.

`xyz.invoka.code` changes whenever a hashed file in `api/app` changes (see [ens-agents.md](ens-agents.md#code-hash)). After such a deploy, run the read-only diff from the repository root using the actual public origin, then publish and verify.

```bash
API_URL=https://invoka-iota.vercel.app ENS_PARENT_NAME=invoka.eth ENS_CHAIN=sepolia \
  pnpm --dir ens publish-records --dry-run
# then, as the owner: publish-records, a2a --send (ERC-8004 files), and verify
```

The owner should review the full draft at `/ens/records` before signing. The draft points the parent directory and profile service to the production origin, lists the public profile only, and clears the profile's price/payment text records if present. Treat the report and manifest links as live on ENS after a fresh resolver read verifies the write. Use `pnpm --dir ens describe gcms-profile.invoka.eth` and check `code_matches_ens`. Then run `pnpm --dir ens run-service gcms-profile.invoka.eth` with the same parent/chain and no file arguments. Keep the resulting transaction link and a matching report URL for the ENS submission.
