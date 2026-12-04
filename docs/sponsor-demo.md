# Invoka sponsor demo

Target **ENS, ParticleCS and Uniswap** for the three partner slots. Apply for finalist judging separately in the dashboard if the entry qualifies. ETHGlobal lists the deadline as December 6, 2026 at 11:00 a.m. Mexico City time and requires a 2–4 minute video. Record any pre-kickoff work in the submission and use the track rules that match the team's entry. [Submission guide](https://ethglobal.com/events/agenticmarkets/info/details) · [Sponsor rules](https://ethglobal.com/events/agenticmarkets/prizes)

On December 3, the protected preview and signed-out production checks returned a live within-budget Uniswap quote and the verified official Bloxchain factory. Production returned `await-ens` for the unpublished service update and `setup-required` for the missing governed account and receipts. Those are the two wallet-owner handoffs.

## What the judge sees

A lab purchasing agent receives a request to profile a synthetic GC-MS sample with a funding cap. It discovers the provider from ENS, checks the provider's published analysis hash and prices the $0.50 test-USDC job on Uniswap. When the buyer agent is short of the USDC the service asks for, it buys exactly that amount on Uniswap with test ETH before it signs the x402 payment. A Base Sepolia governed account records a permitted payout request and refuses the same operation from a wallet without permission. The public sample UI independently runs the analysis and returns its report.

The quote compares a fixed test job against a funding ceiling of 0.0003 WETH before gas. The Bloxchain contract enforces roles and the payout timelock. The ceiling is an Invoka application rule. The Uniswap exact-output quote models the WETH needed to acquire the test USDC, and the funding swap (`web/src/lib/swap.ts`) buys it: one SwapRouter02 `multicall(exactOutputSingle, refundETH)`, capped at 0.0003 ETH including 1% slippage and simulated right before sending. The ParticleCS evidence covers a proposal denominated in test ETH, the native equivalent of that quote amount. A proposal receipt shows a queued action. A later approval and successful inner transaction would show payout completion.

| Sponsor | What code does | What to capture |
| --- | --- | --- |
| ENS | `web/src/lib/ens.ts` reads the roster and adapter records from Sepolia and compares the advertised hash and endpoints with this deployment. `ens/` holds discovery and the owner publisher. | Resolving registered service name, on-chain record update, a fresh name-only MCP or CLI run, and matching report ID. |
| Uniswap | `web/src/lib/sponsor-chain.ts` queries the official Uniswap v3 factory and simulates QuoterV2 exact output. It compares four fee tiers at one Base Sepolia block, selects the cheapest usable quote and applies the cap. Before an x402 payment, `web/src/lib/swap.ts` buys the missing USDC with ETH through SwapRouter02 (`AGENT_FUNDING`: `auto` by default, `swap` for every run, `off`). `web/scripts/uniswap-check.mjs` checks it without sending; `--send` makes one test swap with no payment. | Quote amount, pool, block and buyer decision; the swap tx before the payment tx (run steps and receipt). Set `UNISWAP_SWAP_TX` so `/sponsors` shows a verified swap. File `FEEDBACK.md` and include it in the Uniswap feedback form. |
| ParticleCS | `web/src/lib/particle.ts` loads the published factory and template from the current contracts package. It verifies that a configured account is an official minimal proxy, checks the same action by two senders, checks the success receipt against the Bloxchain ledger, and replays the rejected request as a read-only call at the preceding block to confirm the permission error. | Governed account, role setup transaction, permitted request and permission rejection explorer links, then the Builder Feedback Form. |

The public Next.js routes are [the sponsor page](https://invoka-agentic-market.vercel.app/sponsors) and [the evidence API](https://invoka-agentic-market.vercel.app/api/sponsors). The browser and API share `web/src/lib/sponsor-plan.ts`. It proposes a job only when the published ENS record and a within-budget quote pass. The page reports each integration's live status independently. Quote reads and verification use Base Sepolia. ENS discovery uses Ethereum Sepolia and stays read-only. The buyer agent's server-only key (`AGENT_PRIVATE_KEY`) signs x402 payments and, when funding is on, the Uniswap swap on Base Sepolia.

## Work split

| Owner | Branch and files | Handoff |
| --- | --- | --- |
| ENS and scientific demo | Branch from `master`. Own `ens/`, the sample walkthrough and ENS setup. | Confirm the ENS owner, register `gcms-profile.labagents.eth`, run the production record diff and have the owner sign. Verify name-only discovery and send the resolver transaction and sample report URLs. |
| Sponsored purchasing | Branch from `master`. Own `web/src/lib/sponsor-*.ts`, `web/src/lib/swap.ts`, `web/src/lib/particle.ts`, `web/scripts/particle-prepare.mjs` and the sponsor page/API. | Mint/configure a funded demo account via an operator, verify both transactions, publish evidence vars and prepare the two sponsor submissions. |
| Release | One owner manages `vercel.json`, environment variables and deployment. | Deploy preview, verify both public paths and sponsor status, deploy production, update the runbook and record the commit for judges. |

Use short branches with one owner per file. Coordinate API JSON field changes with the page owner before merging. Keep the existing free browser and MCP demo available while the paid flow is staged.

## Operator sequence

1. Confirm the target chain is Base Sepolia (84532). Use three distinct test wallets as owner, broadcaster and recovery addresses. The mint sender is the owner. The following prints unsigned calldata and the gas limit from the official address catalog. Review and submit it with the owner's wallet, or mint a BasicAccount through the Bloxchain dashboard. Save the clone address and factory receipt.

   ```bash
   cd web
   node scripts/particle-prepare.mjs mint OWNER_ADDRESS BROADCASTER_ADDRESS RECOVERY_ADDRESS
   ```

2. In the governed account, grant the designated request role the execution permission for `__bloxchain_native_transfer__()` and verify its role also permits `executeWithTimeLock` with `EXECUTE_TIME_DELAY_REQUEST`. The factory's registered native selector still needs the matching execution grant. Keep a separate test wallet outside that role. Record the role-configuration transaction. Recheck the role and preflight the payout request as each wallet before sending. [Bloxchain runtime roles](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/docs/runtime-rbac.md) · [GuardController](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/docs/guard-controller.md)
3. From `/api/sponsors`, read `quote.wethWei` for a fresh in-budget quote. Prepare one payout request with a test recipient. This prints an unsigned Base Sepolia transaction with zero outer value and a fixed test payout inside the calldata.

   ```bash
   node scripts/particle-prepare.mjs request ACCOUNT_ADDRESS PAYEE_ADDRESS QUOTE_WETH_WEI
   ```

4. Simulate the identical call with the permitted wallet and the ungranted wallet. Confirm the rejection is `NoPermission`. Submit the permitted request and record the successful receipt and Bloxchain ledger ID. For the paired explorer proof, submit the identical request from the ungranted test wallet with explicit gas after reviewing the expected revert. A reverted testnet transaction still consumes testnet gas. Change only the sender. Keep both hashes. Let the timelock expire before any later approval, and check the internal ledger status if you record a completed payout.
5. Set the public values `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX` and `BLOXCHAIN_REJECTED_TX` in Vercel. Redeploy the target environment and verify the evidence page shows the two linked receipts. If the RPC cannot replay the rejection at the prior block, configure an archive-capable `BASE_SEPOLIA_RPC_URL`. Submit the [ParticleCS feedback form](https://forms.gle/DKkTisEkeEeh7nay7).

## Submission walkthrough

1. Start with the lab's job and spending cap. Resolve the provider from the ENS name with no endpoint supplied by the operator.
2. Show the exact-output price, Base Sepolia pool and buyer approval decision, then the Uniswap swap tx and the x402 payment tx of the same run. Keep the quote and the payout proof within the same test workflow.
3. Show the governed account and both transaction receipts. State whether the payout is queued or settled.
4. Run the GC-MS sample. Show the chromatogram and the input, code and result hashes on the report. Include the Vercel URL, exact public branch/commit, relevant contract and code links, and the required feedback links in the submission.

Primary implementation references are the [Uniswap deployment registry](https://developers.uniswap.org/deployments), the [Uniswap Base v3 deployment guide](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments), and the [Bloxchain official address catalog](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/official-deployed-addresses.json).
