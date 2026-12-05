# Invoka sponsor demo

Target **ENS, ParticleCS and Uniswap** for the three partner slots. Apply for finalist judging separately in the dashboard if the entry qualifies. ETHGlobal lists the deadline as December 6, 2026 at 11:00 a.m. Mexico City time and requires a 2–4 minute video. Record any pre-kickoff work in the submission and use the track rules that match the team's entry. [Submission guide](https://ethglobal.com/events/agenticmarkets/info/details) · [Sponsor rules](https://ethglobal.com/events/agenticmarkets/prizes)

On December 3, the protected preview and signed-out production checks returned a live within-budget Uniswap quote and the verified official Bloxchain factory. Production returned `await-ens` for the unpublished service update and `setup-required` for the missing governed account and receipts. Those are the two wallet-owner handoffs. On December 4 the governed account was minted and configured on Base Sepolia. The allowed request, both permission rejections and the owner's signed approval (payout COMPLETED) were sent, and the app's own top-up code filed request #3. Set the five `BLOXCHAIN_*` values below in Vercel to turn the ParticleCS card to verified.

## What the judge sees

A lab purchasing agent receives a request to profile a synthetic GC-MS sample with a funding cap. It discovers the provider from ENS, checks the provider's published analysis hash and prices the $0.50 test-USDC job on Uniswap. When the buyer agent is short of the USDC the service asks for, it buys exactly that amount on Uniswap with test ETH before it signs the x402 payment. A Base Sepolia governed account records a permitted payout request and refuses the same operation from a wallet without permission. The public sample UI independently runs the analysis and returns its report.

The quote compares a fixed test job against a funding ceiling of 0.0003 WETH before gas. The Bloxchain contract enforces roles and the payout timelock. The ceiling is an Invoka application rule. The Uniswap exact-output quote models the WETH needed to acquire the test USDC, and the funding swap (`web/src/lib/swap.ts`) buys it: one SwapRouter02 `multicall(exactOutputSingle, refundETH)`, capped at 0.0003 ETH including 1% slippage and simulated right before sending. The ParticleCS evidence covers a proposal denominated in test ETH, the native equivalent of that quote amount. A proposal receipt shows a queued action. A later approval and successful inner transaction would show payout completion.

| Sponsor | What code does | What to capture |
| --- | --- | --- |
| ENS | `web/src/lib/ens.ts` reads the roster and adapter records from Sepolia and compares the advertised hash and endpoints with this deployment. `ens/` holds discovery and the owner publisher. | Resolving registered service name, on-chain record update, a fresh name-only MCP or CLI run, and matching report ID. |
| Uniswap | `web/src/lib/sponsor-chain.ts` queries the official Uniswap v3 factory and simulates QuoterV2 exact output. It compares four fee tiers at one Base Sepolia block, selects the cheapest usable quote and applies the cap. Before an x402 payment, `web/src/lib/swap.ts` buys the missing USDC with ETH through SwapRouter02 (`AGENT_FUNDING`: `auto` by default, `swap` for every run, `off`). `web/scripts/uniswap-check.mjs` checks it without sending; `--send` makes one test swap with no payment. | Quote amount, pool, block and buyer decision; the swap tx before the payment tx (run steps and receipt). Set `UNISWAP_SWAP_TX` to the real swap of December 4 (`web/deployments/uniswap-base-sepolia.json`) so `/transparency` and the run page's agent card show it verified. Optional `UNISWAP_API_KEY` adds a Trading API quote beside it. File `FEEDBACK.md` and include it in the Uniswap feedback form. |
| ParticleCS | The lab budget sits in a Bloxchain `BasicAccount` minted by the official `BasicFactory` on Base Sepolia. The buyer agent holds one role, `INVOKA_BUYER_AGENT`, that can only request a native-ETH top-up (`executeWithTimeLock` + `__bloxchain_native_transfer__`). The owner approves after the 1-day timelock, or at once by signing an approval that the broadcaster relays. `web/scripts/particle-demo.mjs` runs every operator step (simulate first, `--send` to send) and logs each tx in `web/deployments/bloxchain-base-sepolia.json`. `web/src/lib/particle.ts` checks the account is an official clone (`isClone` and EIP-1167 code), reads the request back from the account's ledger, replays each rejection at the block before it to decode `NoPermission`, checks the owner's approval from its receipt, and reads the agent's policy and open requests. `web/scripts/particle-verify.mjs` runs that check locally, including negative cases. With `AGENT_TOPUP=bloxchain`, `web/src/lib/particle-topup.ts` makes the paid run file the agent's own top-up request when it is low on ETH. | Governed account, role batch, allowed request, the outsider's identical request reverted with `NoPermission`, the agent's self-approval reverted with `NoPermission`, the owner's approval and payout, and a run step where the agent files a request. Builder Feedback Form. |

The public Next.js routes are [the sponsor page](https://invoka-iota.vercel.app/transparency) and [the evidence API](https://invoka-iota.vercel.app/api/transparency). The browser and API share `web/src/lib/sponsor-plan.ts`. It proposes a job only when the published ENS record and a within-budget quote pass. The page reports each integration's live status independently. Quote reads and verification use Base Sepolia. ENS discovery uses Ethereum Sepolia and stays read-only. The buyer agent's server-only key (`AGENT_PRIVATE_KEY`) signs x402 payments and, when funding is on, the Uniswap swap on Base Sepolia.

## Work split

| Owner | Branch and files | Handoff |
| --- | --- | --- |
| ENS and scientific demo | Branch from `master`. Own `ens/`, the sample walkthrough and ENS setup. | Confirm the ENS owner, register `gcms-profile.labagents.eth`, run the production record diff and have the owner sign. Verify name-only discovery and send the resolver transaction and sample report URLs. |
| Sponsored purchasing | Branch from `master`. Own `web/src/lib/sponsor-*.ts`, `web/src/lib/swap.ts`, `web/src/lib/particle.ts`, `web/scripts/particle-*.mjs` and the sponsor page/API. | Mint/configure a funded demo account via an operator, verify both transactions, publish evidence vars and prepare the two sponsor submissions. |
| Release | One owner manages `vercel.json`, environment variables and deployment. | Deploy preview, verify both public paths and sponsor status, deploy production, update the runbook and record the commit for judges. |

Use short branches with one owner per file. Coordinate API JSON field changes with the page owner before merging. Keep the existing free browser and MCP demo available while the paid flow is staged.

## Operator sequence (Bloxchain, Base Sepolia)

Done on December 4, 2026; every hash is in `web/deployments/bloxchain-base-sepolia.json` and the README's [Bloxchain section](reference.md#sponsor-integrations-bloxchain). Run from `web/` in the main checkout. Keys come from `web/.env` (`AGENT_PRIVATE_KEY`), `ens/.env` (`PRIVATE_KEY`, the owner) and the git-ignored `web/.env.bloxchain` (broadcaster, recovery and outsider test wallets); the script prints addresses only. Without `--send` each step only simulates.

```bash
cd web
E="--env-file=.env --env-file=../ens/.env --env-file=.env.bloxchain"
node $E scripts/particle-demo.mjs status            # balances, account, roles, request status
node $E scripts/particle-demo.mjs mint --send       # owner: BasicFactory.cloneBlox(owner, broadcaster, recovery, 86400)
node $E scripts/particle-demo.mjs fund --send       # owner: gas for agent/outsider/broadcaster, 0.0015 ETH budget
node $E scripts/particle-demo.mjs roles --send      # owner signs, broadcaster relays the role batch
node $E scripts/particle-demo.mjs request --send    # ALLOWED: agent requests 0.0003 ETH to itself
node $E scripts/particle-demo.mjs reject --send     # REJECTED: outsider sends the identical call -> NoPermission
node $E scripts/particle-demo.mjs self-approve --send  # REJECTED: agent approves its own request -> NoPermission
node $E scripts/particle-demo.mjs approve --meta --send  # done: owner signs, broadcaster relays; #2 COMPLETED
node $E scripts/particle-demo.mjs approve --id 3 --meta --send  # the open request #3 (filed by the app), live in the video
node $E scripts/particle-demo.mjs approve --id 3 --send  # or direct, after its timelock (2026-12-05 13:06:27 UTC)
node $E scripts/particle-demo.mjs request --force --send  # another agent request for a demo (logged under "requests")
SESSION_SECRET=... node --env-file=../ens/.env --env-file=.env.bloxchain scripts/approvals-check.mjs --id N  # the /approvals routes (done for #4)
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/particle-verify.mjs  # the /transparency check, locally
```

1. `BasicAccount.MIN_TIME_LOCK_PERIOD` is 1 day, so a shorter timelock reverts `InvalidTimeLockPeriod`. The direct approval (`approveTimeLockExecution`) reverts `BeforeReleaseTime` until the release time. The meta-transaction approval (`approveTimeLockExecutionWithMetaTx`) is not time-bound by design: it needs the owner's EIP-712 signature and the broadcaster's relay, so the video can show approval live.
2. The role batch is one owner-signed `roleConfigBatchRequestAndApprove` relayed by the broadcaster: create `INVOKA_BUYER_AGENT` (max 1 wallet), add the agent, grant it `EXECUTE_TIME_DELAY_REQUEST` on `executeWithTimeLock` and on the native-transfer selector, grant the owner approve/cancel and sign-approve/sign-cancel on native transfer, and grant the broadcaster execute-approve/execute-cancel on native transfer. Bloxchain 1.1.0 does not whitelist native-transfer payees (`ADD_TARGET_TO_WHITELIST` reverts `NotSupported`), so the owner checks the payee when approving.
3. Set the public values in Vercel and redeploy: `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX`, `BLOXCHAIN_REJECTED_TX` and the optional `BLOXCHAIN_SELF_APPROVAL_TX` and `BLOXCHAIN_APPROVAL_TX` (values in the README; `particle-verify.mjs` prints them). `AGENT_TOPUP=bloxchain` turns on the agent's in-app top-up requests; `AGENT_TOPUP_BELOW_ETH` sets the threshold (default 0.0006). Verification replays the rejections at the prior block, which the public `https://sepolia.base.org` RPC serves; set an archive-capable `BASE_SEPOLIA_RPC_URL` if another RPC cannot. Submit the [ParticleCS feedback form](https://forms.gle/DKkTisEkeEeh7nay7) with the Bloxchain section of `FEEDBACK.md`.

## Submission walkthrough

1. Start with the lab's job and spending cap. Resolve the provider from the ENS name with no endpoint supplied by the operator.
2. Show the exact-output price, Base Sepolia pool and buyer approval decision, then the Uniswap swap tx and the x402 payment tx of the same run. Keep the quote and the payout proof within the same test workflow.
3. Show the governed account on `/transparency` and Basescan: the agent's allowed request (queued, ledger #2), the outsider's identical request reverted with `NoPermission`, and the agent's self-approval reverted with `NoPermission`. Then show the owner's approval of #2 and the payout (the card's lifecycle list). For a live moment, show the run step where the agent filed (or is waiting on) its own top-up request, follow "Open approvals →", sign in with the owner's wallet and click **Approve** on #3. The wallet asks for one signature (on Base Sepolia, no gas). The page shows the relayed tx, #3 moves to "approved and paid", and the agent's balance rises by 0.0003 ETH. The CLI fallback is `approve --id 3 --meta --send`.
4. Run the GC-MS sample. Show the chromatogram and the input, code and result hashes on the report. Include the Vercel URL, exact public branch/commit, relevant contract and code links, and the required feedback links in the submission.

Primary implementation references are the [Uniswap deployment registry](https://developers.uniswap.org/deployments), the [Uniswap Base v3 deployment guide](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments), and the [Bloxchain official address catalog](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json).

## The refusal scene (agent refuses to pay)

Before it signs, every paying path (web `/api/run`, the CLI and MCP `run_service`, and A2A) runs the same four checks, in `web/src/lib/trust.ts` and its identical copy `ens/src/trust.ts`: (1) the ENS name resolves to a payee, price and token, (2) the code hash on ENS (`xyz.invoka.code`) equals the hash the service reports for its running code, (3) the 402's price, payee, network and token equal the ENS records, (4) the price is within the agent's cap. If any check fails, the agent signs nothing. The app shows a red **Refused to pay** panel with the ENS value and the service's value side by side. The CLI prints the same checklist and exits with code 2, and MCP returns `refused: true` with the checks. `check_service` (MCP) and `pnpm check-service <name>` (CLI) run the checks without paying.

`web/scripts/tamper-demo.mjs` stages a dishonest service locally, with no production switch. It copies `api/app` to a temporary folder and runs that copy on `127.0.0.1:8011`, with its reports and payments kept in the same folder. A proxy on `:8010` sits in front of it. The script then runs the app's own checks against the real ENS records. It never signs and never touches `api/data`.

```bash
cd web
S="node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/tamper-demo.mjs"
$S code      # one changed line in gcms.py → the code hash differs from ENS → refused
$S price     # the 402 asks 3× the ENS price → refused
$S payee     # the 402 pays 0x…dEaD instead of the ENS addr → refused
$S honest    # control: all four checks pass
$S code --serve   # keep the tampered service up for the web app and the CLI:
#   web/:  API_URL=http://localhost:8010 USE_LOCAL_API=1 pnpm dev   → sign in, gcms-profile, Run
#   ens/:  USE_LOCAL_API=1 API_URL=http://localhost:8010 pnpm check-service gcms-profile.invoka.eth
```

`--service <label>` picks another service (default `gcms-profile`). `INVOKA_PYTHON` points at the API's virtualenv Python when it is not `api/.venv/bin/python`. Tests: `cd web && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test scripts/trust.test.mjs` and `cd ens && pnpm test`.
