# Invoka on Vercel

The project `invoka-agentic-market` under `martelaxes-projects` deploys `web/` (Next.js) and `api/` (FastAPI) together using Vercel Services. Run deployment commands from the repository root. The Next.js service receives the FastAPI binding as `API_URL`. Public ingress sends `/healthcheck`, `/services`, `/reports`, `/ens/records` and `/mcp` to Python. Next.js owns `/` and `/api/*`.

## Current release

| Item | Verified on December 3, 2026 |
| --- | --- |
| Production | [invoka-agentic-market.vercel.app](https://invoka-agentic-market.vercel.app) |
| Protected Preview | [Preview deployment](https://invoka-agentic-market-b4lxvj748-martelaxes-projects.vercel.app) |
| Deployed source | `c58dc96` on `master` |
| Production deployment ID | `dpl_HjkM7iadcXyLWz1ooDrEGakS5bgN` |
| Synthetic result | [Report c6dacf8437993f9e](https://invoka-agentic-market.vercel.app/reports/c6dacf8437993f9e) |
| Sponsor evidence | [Lab purchasing demo](https://invoka-agentic-market.vercel.app/sponsors) · [Evidence JSON](https://invoka-agentic-market.vercel.app/api/sponsors) |

Preview and signed-out Production passed the redesigned homepage, synthetic report, MCP and sponsor checks. Hosted chat and AI reports are deployed and show setup status while `AI_API_KEY` and `AI_MODEL` are missing. Wallet sessions and the internal AI report proxy each have separate secrets for Preview and Production. Local wallet sign-in, chat selection and AI report generation were verified against a provider fixture.

For a rollback to the previous sponsor release, use `dpl_CvRXQrySvEQrAyA951kky5iDkVF6` (source `9101b54`). Deployments currently use manual source uploads or the linked CLI. The Vercel project has no Git integration.

## Demo mode

- The public catalog serves `gcms-profile.labagents.eth`. The body-free HTTP endpoint `POST /services/gcms-profile/run-demo` and MCP tool `run_demo` analyze a bundled synthetic mzML sample. The report includes the input hash, analysis code hash, result hash and two integrated peaks near 1.5 and 3.5 minutes.
- The hosted API rejects uploads and external file URLs. Wallet sign-in, paid analysis and other GC-MS services remain available in the local development configuration.
- The first request computes the sample and stores the report and result together in the private `invoka-demo-reports` Blob store. Repeat requests for the same fixture, service, code and parameters reuse the report. The count in the directory measures saved reports. Preview and Production use distinct keys. The API serves the report and result JSON through `/reports/<id>` and `/reports/<id>/result`.
- The browser shows whether the service records came from ENS or the API's draft. The code comparison checks the advertised analysis hash against the published record.

## Environment

| Setting | Where it comes from |
| --- | --- |
| `ENS_PARENT_NAME=labagents.eth`, `ENS_CHAIN=sepolia` | Set for Preview and Production |
| `API_URL` | Vercel injects the service binding into Next.js |
| `PUBLIC_URL` | Optional canonical origin override. By default use the Vercel preview URL or production domain |
| `BLOB_STORE_ID`, `VERCEL_OIDC_TOKEN` | Private Blob connection with Vercel OIDC |
| `INVOKA_DEMO_ONLY=1` | Enable demo mode in both apps outside Vercel. Vercel also enables it automatically |
| `AI_API_URL`, `AI_API_KEY`, `AI_MODEL` | Configure a supported OpenAI-compatible provider for chat and AI reports. Keep the API key in Vercel secrets |
| `SESSION_SECRET`, `INVOKA_INTERNAL_API_SECRET` | Server-side secrets. The first signs wallet sessions. The second authenticates AI-report requests from Next.js to FastAPI |
| `BASE_SEPOLIA_RPC_URL` | Optional server RPC for live Uniswap quotes and ParticleCS evidence. Public fallbacks are built in |
| `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX`, `BLOXCHAIN_REJECTED_TX` | Optional public Base Sepolia addresses and transaction hashes. Add them to the correct Vercel environment after the operator run |

For a local rehearsal, run the API with `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=labagents.eth PUBLIC_URL=http://127.0.0.1:8000 .venv/bin/uvicorn app.main:app --port 8000` from `api/`. From `web/`, run `INVOKA_DEMO_ONLY=1 ENS_PARENT_NAME=labagents.eth API_URL=http://127.0.0.1:8000 PUBLIC_URL=http://127.0.0.1:8000 pnpm dev`. Local demo reports go under `REPORTS_DIR/demo/`.

## Deploy and verify

1. Run the repository checks in [AGENTS.md](../AGENTS.md). Run `vercel link --project invoka-agentic-market --scope martelaxes-projects` from the repo root if the CLI is unlinked. Verify the team and project before you send a deployment.
2. Run `vercel deploy` and wait for Ready. Verify the protected preview with an authenticated browser or `vercel curl`.
3. Check `/healthcheck` and `/api/health`. Open the directory, click **Run demo sample**, confirm the two peaks and open **Full result JSON**. Fetch the report after rerunning and confirm the ID and hash are stable.
4. Initialize an MCP Streamable HTTP session at `/mcp`, list tools, call `run_demo` and compare its report ID with the browser. Confirm direct POSTs to the upload and URL routes return 403 and the public catalog contains just the profile service.
5. Deploy the verified source via `vercel deploy --prod`. Repeat these checks on the production alias in a signed-out browser and record the deployment and commit. For a regression in production, use the prior working deployment in Vercel and rerun the same checks against the alias.
6. Verify `/sponsors` and `/api/sponsors` on the same deployment. Check the Uniswap quote has a live block and a pool address. Compare ENS and ParticleCS states with the evidence described in [sponsor-demo.md](sponsor-demo.md).
7. Check the new homepage. With an AI provider configured, sign in with a Sepolia wallet and test chat, the service pick and the AI report for the synthetic sample. Without a provider, verify that the homepage shows the pending status and the raw report still works. Direct AI-report generation through the public Python route must require the server credential.

## ENS handoff

The December 3 production dry run found 12 Sepolia record changes. The published records still need the ENS owner's signature.

Once production passes, run the read-only diff from the repository root using the actual public origin.

```bash
API_URL=https://invoka-agentic-market.vercel.app ENS_PARENT_NAME=labagents.eth ENS_CHAIN=sepolia \
  pnpm --dir ens publish-records --dry-run
```

The owner should review the full draft at `/ens/records` before signing. The draft points the parent directory and profile service to the production origin, lists the public profile only, and clears the profile's price/payment text records if present. Treat the report and manifest links as live on ENS after a fresh resolver read verifies the write. Use `pnpm --dir ens describe gcms-profile.labagents.eth` and check `code_matches_ens`. Then run `pnpm --dir ens run-service gcms-profile.labagents.eth` with the same parent/chain and no file arguments. Keep the resulting transaction link and a matching report URL for the ENS submission.
