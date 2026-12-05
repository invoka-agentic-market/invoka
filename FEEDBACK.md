# Developer feedback

## Uniswap

Invoka's buyer agent (`concierge.labagents.eth`) pays analysis services with x402 in USDC on Base Sepolia. When it is short of the token a service asks for, it buys exactly the missing amount on Uniswap v3 with ETH, then signs the payment. It takes the cheapest QuoterV2 exact-output quote across the four fee tiers at one block. It checks quote plus 1% slippage against a 0.0003 ETH cap, simulates, and sends one SwapRouter02 transaction: `multicall(deadline, [exactOutputSingle, refundETH])`. The code is in [swap.ts](web/src/lib/swap.ts) and [sponsor-chain.ts](web/src/lib/sponsor-chain.ts), the steps are listed in the [README](docs/reference.md#sponsor-integrations-uniswap), and the live view is at [invoka-iota.vercel.app/sponsors](https://invoka-iota.vercel.app/sponsors).

On December 4, 2026 the agent made one real swap through this code: 0.000122242 ETH for exactly 0.50 USDC in the 0.3% WETH/USDC pool ([tx](https://sepolia.basescan.org/tx/0x8a360f84579f4800b062d78e5d12244efaf802082fcf97487700d1e68a65b80b)). The ETH taken matched the QuoterV2 quote to the wei, and the 1% slippage room came back through `refundETH` in the same transaction. That swap was a test with no x402 payment. In normal runs the agent swaps only when it is short of USDC.

We also added an optional Trading API quote (`UNISWAP_API_KEY`), recorded next to each swap as a cross-check. At the time of writing we had not run it with a key, so we cannot report on its Base Sepolia quotes yet.

What worked well:

- The [v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments) page lists the Base Sepolia factory, QuoterV2 and SwapRouter02 next to mainnet. Calling the router's `factory()` and `WETH9()` let the agent confirm it talks to the official deployment before sending anything.
- Exact output fits machine payments. x402 asks for an exact token amount, and `exactOutputSingle` plus `refundETH` in one multicall buys exactly that with native ETH. No approval or Permit2 step is needed.
- QuoterV2 quotes pinned to one block make the agent's decision reproducible, and the pool's `Swap` event gives the ETH actually spent.
- The Trading API's OpenAPI file (`https://trade-api.gateway.uniswap.org/v1/api.json`) is complete and easy for scripts and agents to read. The `x-agent-info` header (`decision_origin: autonomous`) is a nice way for an agent to say what it is.

What slowed us down:

- The docs call UniversalRouter the preferred entry point, replacing SwapRouter02, but we found no short example of "exact output paid in native ETH, refund the rest" with it. Encoding that command sequence correctly is much harder than SwapRouter02's multicall, so we stayed on SwapRouter02. A minimal viem example for that case would help.
- The official `pay-with-any-token` skill lists only mainnet chains for the Trading API (1, 8453, 42161, 10, 137 and 130). So at first we thought the API could not fund payments on Base Sepolia, where the public x402 facilitator runs, and we wrote the contract path ourselves. Late in the hackathon we found that the API's `ChainId` enum and the Swapping API FAQ include Base Sepolia (84532), Sepolia and Unichain Sepolia. The skill should list the testnets too.
- The same skill documents x402 v1 (`X-PAYMENT`, `maxAmountRequired`). x402 v2 uses `PAYMENT-REQUIRED` and `PAYMENT-SIGNATURE`, and the field is `amount`.
- The skill asks for a human confirmation before every transaction. A server-side agent cannot do that, so we used a policy instead: payee and price checked against ENS, an ETH cap per run, 1% slippage and a simulation right before sending. Guidance for autonomous agents (caps, simulation, router allowlists) would be useful.
- The `/quote` reference page and the integration guide show no example response, and the request example in the OpenAPI file is `EXACT_INPUT`. We read the response fields (`quote.input.amount`, `routeString`, `blockNumber`) from the OpenAPI file. One exact-output example with native ETH in would help.
- QuoterV2's quote functions are not `view`, so `readContract` fails and you need `simulateContract` (an `eth_call`). One line in the quoter docs would save time.
- On Base Sepolia the WETH/USDC pools disagree a lot across fee tiers. For 0.50 USDC we saw 0.000139 ETH (0.3%), 0.000142 (0.05%), 0.000145 (1%) and 0.000196 (0.01%). An agent must compare tiers, and a testnet note would warn builders.
- The unified deployments page is about 6.6 MB of HTML. Linking its JSON export from each protocol's deployment page would make it easier for scripts and agents.
- Including the block number in quote examples would make agent decision evidence easier to reproduce.

This file is submitted through the [Uniswap Developer Feedback Form](https://developers.uniswap.org/hackathon-feedback) as part of the prize entry.

## Bloxchain

Invoka keeps the lab's purchasing budget in a Bloxchain `BasicAccount` on Base Sepolia, minted through the official `BasicFactory` with `@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2. The buyer agent (`concierge.labagents.eth`) holds one runtime role that can only request a native-ETH top-up (`executeWithTimeLock` with the native-transfer selector). The owner approves after the 1-day timelock, or at once by signing an approval that the broadcaster relays. A wallet with no role sent the identical request and was reverted with `NoPermission`. So was the agent when it tried to approve its own request. The owner then approved by signature, the broadcaster relayed it, and the account paid the agent 0.0003 ETH. In the app, the agent files its own top-up request when it runs low on ETH. The owner approves or cancels it on the Approvals page: the browser wallet signs the meta-transaction, and our server relays it with the broadcaster key. The code is in [particle-demo.mjs](web/scripts/particle-demo.mjs), [particle.ts](web/src/lib/particle.ts) and [particle-topup.ts](web/src/lib/particle-topup.ts). Every tx is listed in the [README](docs/reference.md#sponsor-integrations-bloxchain), and the live view is at [invoka-iota.vercel.app/sponsors](https://invoka-iota.vercel.app/sponsors).

What worked well:

- `official-deployed-addresses.json` ships in the contracts package. `resolveOfficialNetwork`, `getOfficialBasicMint` and `basicFactorySendGasLimit` give the factory, template and send gas without copying addresses. Checking the factory's `implementation()` and `isClone` makes "official" verifiable from a web page.
- Custom errors carry the caller: `NoPermission(address)` decodes from a plain `eth_call`. A rejection can be proved by replaying the reverted tx at the block before it.
- `generateUnsignedMetaTransactionForNew/ForExisting` return the EIP-712 digest. We check it against `hashTypedData(buildMetaTxTypedData(...))` before the owner signs, so a version or encoding mismatch fails before any gas is spent.
- `txIdFromReceipt` and `readInnerOutcomes` make "outer tx succeeded, inner op failed" visible. `resolveHandlerForSelectors` removed the guesswork around `handlerForSelectors`.
- "Five things the revert will teach you" explained whitelist vs permission and meta-approve vs timelock better than the API reference.
- The signed approval worked on the first try: `createMetaTxParams` → `generateUnsignedMetaTransactionForExisting` → owner signs the digest → broadcaster sends `approveTimeLockExecutionWithMetaTx` (180k gas). `readInnerOutcomes` on that receipt gives the `COMPLETED` status, so a web page can prove an approval from one receipt.
- Role-gated reads accept any role holder, so the agent can read its own policy (`getActiveRolePermissions`) and the pending list with its own address. That let the agent check for an open request before filing a new one.
- "For AI agents" and "Approve with an agent's help" in the docs matched what we built: a narrow request-only role, approval left to a person.
- Moving the approval into a web page was easy. The server builds the meta-transaction, and `buildMetaTxTypedData` turns it into typed data that a browser wallet signs with plain `eth_signTypedData_v4`. That signature equals the raw-digest signature the script made, so the same relay call worked unchanged. The signed cancel (`cancelTimeLockExecutionWithMetaTx`) uses the same flow.

What slowed us down:

- `ROLES` from the SDK is wrong with viem 2.58: `ROLES.OWNER_ROLE` is the hex of the hex string (`0x3078623139…`), not `keccak256("OWNER_ROLE")`. `CORE_ROLE_HASHES` is correct. A role batch built with `ROLES` would target a role that does not exist.
- Mint gas has little headroom on Base Sepolia. `estimateGas` for `cloneBlox` returns exactly 16,777,216, the cap. Binary search with `eth_call` shows the mint needs about 16.67M, so the margin is about 110k gas. A slightly larger template or a gas-schedule change would stop the official mint from fitting.
- The only official template has `MIN_TIME_LOCK_PERIOD = 1 day`. For a hackathon demo, the timelock path cannot be shown end to end in one session. A documented testnet template with a short floor would help, or a note that pointed to the meta-approve path for demos.
- Native-transfer payees cannot be whitelisted in 1.1.0 (`ADD_TARGET_TO_WHITELIST` reverts `NotSupported`). We wanted the agent to request top-ups only to its own address. We could only restrict who may request, not to whom. A per-role payee restriction would make agent budgets much safer. Failing that, a documented hook recipe would help.
- `flowReadiness` cannot report a native-transfer flow as open. It needs `targets`, an empty list fails closed, and the docs say not to pass native payees. We checked with direct reads and simulations instead.
- Ledger reads such as `getTransaction` and `getActiveRolePermissions` are role-gated. A public evidence page has to `eth_call` as a role holder (we read as the owner). A public read of a tx record's status would make on-chain evidence easier to show to third parties.
- `roleConfigBatchRequestAndApprove` succeeds even when the batch fails inside the account. We dry-ran `executeRoleConfigBatch` with an `eth_call` from the account's own address before relaying. Documenting that preflight, or offering an SDK helper for it, would save a wasted transaction.
- The RuntimeRBAC guide's batch example is pseudo-code (`encodeAbiParameters(['string', …])`, `signMessage({ raw })`) and does not match the SDK encoders. Those encoders take unused `client`/`definitionAddress` arguments (`encodeCreateRole(null, null, name, max)`). A runnable viem example (mint → role batch → request → approve) would have saved hours.
- `BasicFactory.sol`'s header still says "No official deployment is declared", while the shipped catalog declares it official on many networks.
- For a browser approval, the wallet must be on the account's chain, because MetaMask refuses typed data whose domain `chainId` is not the active chain. A note in the meta-transaction guide would help. The SDK's `MetaTransaction` type uses enums for `status` and `action`, while viem returns plain numbers from `generateUnsignedMetaTransactionForExisting`. So passing the contract's own output to `buildMetaTxTypedData` needs a type cast in TypeScript.
- `getPendingTransactions` returns only ids. To find "my open request", an agent reads every pending record. A filter by requester, or a per-role spending limit (amount per period), would let an account cap an agent's top-ups on chain. Today the cap is only in our code and in the owner's review.

This file is submitted through the [Bloxchain Builder Feedback Form](https://forms.gle/DKkTisEkeEeh7nay7) as part of the prize entry.
