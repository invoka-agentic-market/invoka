# Developer feedback

## Uniswap

Invoka's buyer agent (`concierge.labagents.eth`) pays analysis services with x402 in USDC on Base Sepolia. When it is short of the token a service asks for, it buys exactly the missing amount on Uniswap v3 with ETH, then signs the payment. It takes the cheapest QuoterV2 exact-output quote across the four fee tiers at one block. It checks quote plus 1% slippage against a 0.0003 ETH cap, simulates, and sends one SwapRouter02 transaction: `multicall(deadline, [exactOutputSingle, refundETH])`. The code is in [swap.ts](web/src/lib/swap.ts) and [sponsor-chain.ts](web/src/lib/sponsor-chain.ts), the steps are listed in the [README](README.md#sponsor-integrations-uniswap), and the live view is at [invoka-iota.vercel.app/sponsors](https://invoka-iota.vercel.app/sponsors).

What worked well:

- The [v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments) page lists the Base Sepolia factory, QuoterV2 and SwapRouter02 next to mainnet. Calling the router's `factory()` and `WETH9()` let the agent confirm it talks to the official deployment before sending anything.
- Exact output fits machine payments. x402 asks for an exact token amount, and `exactOutputSingle` plus `refundETH` in one multicall buys exactly that with native ETH. No approval or Permit2 step is needed.
- QuoterV2 quotes pinned to one block make the agent's decision reproducible, and the pool's `Swap` event gives the ETH actually spent.

What slowed us down:

- The docs call UniversalRouter the preferred entry point, replacing SwapRouter02, but we found no short example of "exact output paid in native ETH, refund the rest" with it. Encoding that command sequence correctly is much harder than SwapRouter02's multicall, so we stayed on SwapRouter02. A minimal viem example for that case would help.
- The official `pay-with-any-token` skill uses the Trading API, which supports chains 1, 8453, 42161, 10, 137 and 130. It cannot fund payments on Base Sepolia, where the public x402 facilitator runs, so testing end to end on testnet means writing the contract path yourself. Testnet support, or a documented contract-only fallback in the skill, would close that gap.
- The same skill documents x402 v1 (`X-PAYMENT`, `maxAmountRequired`). x402 v2 uses `PAYMENT-REQUIRED` and `PAYMENT-SIGNATURE`, and the field is `amount`.
- The skill asks for a human confirmation before every transaction. A server-side agent cannot do that, so we used a policy instead: payee and price checked against ENS, an ETH cap per run, 1% slippage and a simulation right before sending. Guidance for autonomous agents (caps, simulation, router allowlists) would be useful.
- QuoterV2's quote functions are not `view`, so `readContract` fails and you need `simulateContract` (an `eth_call`). One line in the quoter docs would save time.
- On Base Sepolia the WETH/USDC pools disagree a lot across fee tiers. For 0.50 USDC we saw 0.000139 ETH (0.3%), 0.000142 (0.05%), 0.000145 (1%) and 0.000196 (0.01%). An agent must compare tiers, and a testnet note would warn builders.
- The unified deployments page is about 6.6 MB of HTML. Linking its JSON export from each protocol's deployment page would make it easier for scripts and agents.
- Including the block number in quote examples would make agent decision evidence easier to reproduce.

This file is submitted through the [Uniswap Developer Feedback Form](https://developers.uniswap.org/hackathon-feedback) as part of the prize entry.
