# Invoka: full reference

Everything in detail: how each analysis works, every on-chain transaction, the ENS
records, the API, and the known limits. For a short overview, start at the
[README](../README.md).

**Agents that check what they buy before they pay.** Every service is an ENS name; the buyer agent pays only when the service matches it.

The [Vercel deployment runbook](deployment.md) covers the public synthetic sample, Preview and Production checks, and the ENS publishing handoff. See [AGENTS.md](../AGENTS.md) for repository ownership and verification.

The [Transparency page](https://invoka-iota.vercel.app/transparency) shows ENS discovery, a live Uniswap funding quote and ParticleCS governance evidence. The page is linked from the header of the site. The [sponsor runbook](sponsor-demo.md) describes the flow, evidence and handoffs.

On the [hosted app](https://invoka-iota.vercel.app), connect a wallet to analyze one private mzML or mzML.gz file and reopen the saved report from **My reports**. The free pilot currently accepts files up to 24 MiB and five uploads per wallet per UTC day. Visitors can open **Try the public sample** to see a reproducible result.

Signed-in chat offers **Standard** for service selection and ordinary questions, and **Deep reasoning · Nebius** when its credentials are configured. Use **Ask about this report** on a private result to ask about its measured peaks. The response is based on the peak summary selected by the report owner.

*Invoka* comes from the Latin *invoca*, "call upon": you invoke a service by its name.

Every service has its own ENS name, for example `gcms-profile.invoka.eth`.
The name's records say what the service does, where to call it, which code it runs and where its past reports are.
A person (through the web app) or an AI agent (through MCP) only needs the name: everything else is read from ENS.
Agents pay each other with **x402**: a buyer agent with its own ENS name (`concierge.invoka.eth`) finds a service on ENS,
runs four checks against the service's ENS records (name, running code hash, 402 terms, its own cap), and only then signs a USDC payment. No wallet pop-up and no gas.
People sign in with their wallet only so their analyses are kept under their address.

Any service can be published this way. Invoka's own services analyse GC-MS data (`.mzML` files) for phytochemistry, fit dose-response tables for toxicology, and explain EVM transactions. Outside sellers list their own services as `<label>.market.invoka.eth` ([docs/market.md](market.md)).

| ENS name | What it does | Input | Price |
| --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | Finds and integrates peaks; returns a peak table (retention time, area %) | 1 | 0.50 USDC |
| `gcms-identify.invoka.eth` | Peaks + compound identification against a local copy of the MoNA GC-MS library, with PubChem names, formulas and structures, and exact-mass candidates for unmatched peaks of high-resolution runs | 1 | 1.00 USDC |
| `gcms-compare.invoka.eth` | Compares runs: alignment, TIC correlation, matched peaks, PCA, similarity verdict | 2–10 | 1.00 USDC |
| `ld50-fit.invoka.eth` | Dose-response curve from counted outcomes: the 50% dose with a 95% confidence interval (an LD50/LC50 when the counted endpoint is death) | 1–6 tables | 0.50 USDC |
| `explain-tx.invoka.eth` | Explains one EVM transaction in plain English: who sent what to whom, the decoded call, token transfers, status and fee | a tx hash (+ chain) | 0.05 USDC |

### How a dose-response run is processed

Toxicology data arrives in whatever shape a lab exports, so reading the file and fitting the
curve are two separate steps ([api/app/doseresponse.py](../api/app/doseresponse.py)):

1. **Read.** CSV, TSV or Excel (`.xlsx`). The header row is found by scanning the first rows for a
   dose column and an outcome column, so title rows and blank lines above the table are fine.
   Column names are recognised in English, Portuguese and Spanish (`dose`, `concentração`,
   `mortos`, `muertos`, `total`, `n`…), `1,5` is read as a decimal, the dose unit is taken from the
   header (`Dose (mg/kg)`), a group size written once as `n = 20` is used for every row, and a
   mortality `%` column is turned into counts. The result is one canonical table — dose, affected,
   group size — and **the column mapping it chose is returned with the result**, so it can be checked.
2. **Fit.** A binomial model on log10(dose), with both the probit and the logit link, by iteratively
   reweighted least squares. Groups at 0% or 100% are handled: the working response is formed so
   that `dp/dη` cancels instead of dividing, and each step is halved until the deviance stops rising.
3. **Control.** The untreated control is never part of the regression. A non-zero control response is
   removed from the treated groups with Abbott's correction; a control at or above 50% is refused.
4. **Estimate.** The dose at 10%, 50% and 90% effect. The interval comes from Fieller's theorem,
   because the estimate is a ratio of two fitted coefficients; when the slope is too imprecise the
   interval is reported as unbounded rather than as a falsely narrow range.
5. **Fit quality.** Pearson chi-square against its degrees of freedom. When the groups scatter more
   than binomial sampling explains, the interval is widened by the heterogeneity factor and uses t
   instead of z (Finney). Flat responses, no partial responses and extrapolated estimates each get a
   plain warning. So does a table without a dose unit in its header, and one whose response column
   does not say it counts deaths: the 50% dose is an LD50/LC50 only when the endpoint is death in a
   described study (species, route, exposure time), otherwise an ED50/EC50.
6. **Comparison.** With more than one file, every sample is fitted separately and reported against the
   first as a potency ratio; an interval that excludes 1 means the samples differ at the 5% level.

Both links are checked against base R's `glm(cbind(dead, total - dead) ~ log10(dose), binomial)`:
the coefficients, the deviance and the LD50 agree to five decimal places or better
([api/tests/test_doseresponse.py](../api/tests/test_doseresponse.py)).

### How an explain-tx run is processed

[api/app/txexplain.py](../api/app/txexplain.py) is deterministic; an AI summary is added on top,
never instead of it.

1. **Find.** The transaction and its receipt are read over public JSON-RPC (`ETHEREUM_RPC_URL`,
   `BASE_RPC_URL`, `SEPOLIA_RPC_URL`, `BASE_SEPOLIA_RPC_URL` override the defaults) on the chain the
   caller names, or on Base Sepolia, Sepolia, Base and Ethereum in turn. A bad or unknown hash fails
   before anything is charged.
2. **Decode.** A local ABI table covers ERC-20/721, WETH, EIP-3009 (how x402 payments settle),
   Uniswap routers, Multicall3 and ENS calls, including calls nested in batches. Unknown selectors
   fall back to a public signature lookup, marked unverified (`TX_SIGNATURE_LOOKUP=0` turns it off).
3. **Explain.** Transfer logs become token movements with symbols and decimals read from the token
   contracts; addresses get their ENS primary names (`TX_ENS_NAMES=0` turns it off). The result is a
   headline and step-by-step lines: who sent what to whom, the call, status and fee (with the L1 fee
   on Base).
4. **Summary.** With an AI provider configured (`TX_AI_SUMMARY=0` turns it off), a short summary is
   written from that result. If the provider fails, the run still returns the full explanation.

Input is `{"tx_hash": "0x…", "chain": "base-sepolia"}` (chain optional) on `POST /services/explain-tx/run-input`,
`run_service(..., input=...)` over MCP, or a data part (or just the hash in text) over A2A.

### How a GC-MS run is processed

The steps follow what GC-MS data-analysis software does ([api/app/gcms.py](../api/app/gcms.py)):

1. **One scan function.** Some instruments interleave full scans with small targeted scans (Waters "functions", Thermo filters). The chromatogram uses the full scan, or the strongest function when every scan is targeted. Summing them all gives a saw-tooth trace with hundreds of false peaks. The report says which function was used and what was left out.
2. **Light smoothing.** The Savitzky-Golay window covers about 2 s on each side of each point. Runs with one scan every 3 s are not smoothed, so their peaks keep their shape.
3. **Baseline.** A morphological opening over 60 s follows column bleed and drift under the peaks.
4. **Peaks.** A peak must rise above the baseline by at least 5 × the noise (S/N ≥ 5) and by the noise-threshold % of the tallest peak. Its integration ends on the baseline (B) or in a valley shared with a neighbour (V). The table gives type (BB, BV, VV…), width at half height, height and area above the baseline, area % and S/N. Apex times are refined with a parabola through the top three scans.
5. **Spectra.** Each peak's spectrum is its apex scan minus the scans where its integration starts and ends, which removes bleed and background ions. It is binned to nominal mass.
6. **Identification** (`gcms-identify`). Each spectrum is searched in a local copy of the public GC-MS (electron ionization) spectra of [MassBank of North America](https://mona.fiehnlab.ucdavis.edu/downloads) (MoNA), downloaded on December 4, 2026: 15,538 spectra from MassBank, HMDB, FiehnLib, NIST plant metabolites and others, in [api/app/spectral_library](../api/app/spectral_library). The search works like NIST MS Search: heavier ions count more (m/z³ × intensity^0.6), and the score from 0 to 1000 combines the dot product with the intensity ratios of neighbouring ions (Stein & Scott, 1994). A hit must share at least 3 ions with the peak and score at least 700. Each match lists the compound, its InChIKey and formula, the reverse score (only the library spectrum's ions), the library record and up to 4 other candidates. The search takes milliseconds and needs no network. Spectra with fewer than 3 ions are skipped. Results depend on the library: compounds that are not in it cannot be found, and spectra from other ionization modes (CI, ESI, negative ions) will not match. The library file's SHA-256 is in its sidecar JSON, which is part of the published code hash. `MONA_ONLINE=1` also asks MoNA's online search about peaks the local library could not name. To rebuild the library, run [api/scripts/build_library.py](../api/scripts/build_library.py).
7. **PubChem** (`gcms-identify` only, [api/app/pubchem.py](../api/app/pubchem.py)). PubChem cannot search by spectrum, so it never names a peak by itself. It is used two ways:
   - **Matched peaks.** Each library match is looked up by InChIKey, or by name when there is none. The report adds the PubChem CID, IUPAC name, formula, monoisotopic mass, SMILES, a link to the compound page and a structure image.
   - **Unmatched peaks of high-resolution runs.** A run counts as high resolution when its m/z values have real third and fourth decimals and most base peaks sit more than 0.05 from a whole number. Unit-mass GC-MS data is never searched. For the 10 largest unmatched peaks, the base-peak ion is read as the molecular ion: M+• or [M+H]+ in positive mode, M-• or [M-H]- in negative mode (the polarity comes from the file). That gives a neutral mass, and PubChem is searched within ±5 ppm. Up to 5 compounds are kept per ion, in PubChem's own order, which lists well-known compounds first. Salts, mixtures, charged and isotope-labelled entries are skipped. These are **candidates, not identifications**: the same mass fits many structures, and the base peak may be a fragment.

   Only compound names, InChIKeys and masses go to PubChem, never file names or wallet data. Requests stay under PubChem's limit of 5 per second and time out after 8 s. If PubChem is slow or down, the run still succeeds without the PubChem fields. `PUBCHEM_LOOKUPS=0` turns it off.


## Sponsor integrations: Uniswap

The buyer agent (`concierge.invoka.eth`) pays services with x402 in USDC on Base Sepolia. When it is short of the token a service asks for, it **buys exactly the missing amount on Uniswap v3 with ETH, then pays**. Uniswap is part of the payment path, not a side quote.

1. The service answers HTTP 402. The agent checks the request against the service's ENS records ([route.ts#L112](../web/src/app/api/run/route.ts#L112)).
2. [`fundPayment`](../web/src/lib/swap.ts#L103) reads the agent's balance of the requested token and decides how much to buy ([`amountToBuy`](../web/src/lib/sponsor-chain.ts#L217)).
3. [`bestExactOutputQuote`](../web/src/lib/sponsor-chain.ts#L65) gets a QuoterV2 exact-output quote from every fee tier (0.01%, 0.05%, 0.3%, 1%) at one block, and takes the cheapest pool.
4. The quote plus 1% slippage must fit the agent's swap cap: `AGENT_MAX_SWAP_ETH`, default 0.001 ETH, about 3 test USDC (the largest price an agent pays per run is 2.00 USDC) ([`maxEthIn`](../web/src/lib/sponsor-chain.ts#L224), [cap check](../web/src/lib/swap.ts#L164)).
5. One transaction to SwapRouter02: `multicall(deadline, [exactOutputSingle, refundETH])`, paid in ETH, with the agent as recipient ([`fundingSwapCall`](../web/src/lib/sponsor-chain.ts#L232)). It is simulated right before it is sent ([swap.ts#L187](../web/src/lib/swap.ts#L187)). The ETH actually spent is read from the pool's `Swap` event ([swap.ts#L210](../web/src/lib/swap.ts#L210)).
6. Only then does the agent sign the x402 payment ([route.ts#L130](../web/src/app/api/run/route.ts#L130)). The run's steps and receipt show the swap with a Basescan link ([page.tsx#L1076](../web/src/app/page.tsx#L1076)). If any step fails, nothing is paid.

`AGENT_FUNDING=auto` (default) swaps only when the agent is short. `swap` buys the full price before every payment, for a repeatable demo. `off` never swaps. The [sponsors page](https://invoka-iota.vercel.app/sponsors) shows the mode, the live quote, and a recorded swap (`UNISWAP_SWAP_TX`) verified on chain ([`verifySwap`](../web/src/lib/sponsor-chain.ts#L172)). The run page shows the mode and that swap on the buyer agent's card. When a run does not swap, its payment step says why (for example, the agent already holds enough USDC).

**Real swap on Base Sepolia (December 4, 2026).** The buyer agent ran `fundPayment` through `scripts/uniswap-check.mjs --send` and bought exactly 0.50 USDC. This tx has no x402 payment. It is logged in [uniswap-base-sepolia.json](../web/deployments/uniswap-base-sepolia.json).

| What | Value |
| --- | --- |
| Swap tx | [`0x8a360f84…a65b80b`](https://sepolia.basescan.org/tx/0x8a360f84579f4800b062d78e5d12244efaf802082fcf97487700d1e68a65b80b), block 67336390 |
| From | buyer agent `0xa888841a5eF670Fe103BD050a6386800daAA8A94` (`concierge.invoka.eth`) |
| Bought | 0.50 USDC (exact output) |
| Paid | 0.000122242439915937 ETH, equal to the QuoterV2 quote at block 67336380. The 1% slippage room (0.000001222 ETH) was refunded in the same tx. |
| Pool | WETH/USDC 0.3% [`0x46880b40…dD25F4Ad`](https://sepolia.basescan.org/address/0x46880b404CD35c165EDdefF7421019F8dD25F4Ad), the cheapest of the four fee tiers |

**Swap, then pay, in one run (December 4, 2026).** With `AGENT_FUNDING=swap`, one paid run through the web app did all three steps in order: the agent bought exactly 0.50 USDC on Uniswap ([swap](https://sepolia.basescan.org/tx/0x4779ae8c84da78d5250a0fd0eaf5c2746dfc42c24bcc5048b9d9032bfd837616)), paid the service with x402 ([payment](https://sepolia.basescan.org/tx/0x0681530c91156c0f16b98de833e63e3bb8ba76e5b5fa2d2f52418989856afdd5)), then wrote the purchase to its own ENS name ([ENS record](https://sepolia.etherscan.io/tx/0x404ca02134c7fa6d46d4c62e5c8c5e05c817aa03db0428f26371a51054994d81)).

**Uniswap Trading API (optional).** With `UNISWAP_API_KEY` set, the agent also asks the [Trading API](https://developers.uniswap.org/docs/api-reference/aggregator_quote) for an exact-output quote of the same purchase (native ETH in, v2/v3/v4 routes, `x-agent-info: autonomous`). [`tradingApiQuote`](../web/src/lib/sponsor-chain.ts#L104) records it next to the swap and on `/transparency` as a cross-check. The swap itself still uses the on-chain QuoterV2 price and SwapRouter02, so a missing key or an API error never blocks a payment.

| Contract (Base Sepolia, 84532) | Address |
| --- | --- |
| UniswapV3Factory | `0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24` |
| QuoterV2 | `0xC5290058841028F1614F3A6F0F5816cAd0df5E27` |
| SwapRouter02 | `0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4` |
| WETH | `0x4200000000000000000000000000000000000006` |
| USDC (Circle, the x402 token) | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |

The addresses come from the [Uniswap v3 Base deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments) page ([sponsor-chain.ts#L24](../web/src/lib/sponsor-chain.ts#L24)). To check the integration without sending anything, run `cd web && node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/uniswap-check.mjs`. It tests the rules, takes a live quote, simulates the exact swap with `eth_call`, and checks the guards. With `UNISWAP_API_KEY` set it also prints the Trading API quote. Add `--send` for one real test swap, with no x402 payment. Developer feedback is in [FEEDBACK.md](../FEEDBACK.md).

## Sponsor integrations: Bloxchain

The lab's purchasing budget sits in a **Bloxchain governed account** on Base Sepolia. The buyer agent (`concierge.invoka.eth`) can ask it for ETH to fund a run, but it cannot move the money: its role can only *request* one kind of action, a native-ETH top-up. The lab manager (owner) approves. The account enforces this on chain: a wallet without the role that sends the identical request is reverted with `NoPermission`, and so is the agent when it tries to approve its own request. The full cycle is on Base Sepolia: request, two refusals, the owner's approval, and the 0.0003 ETH payout to the agent. In the app, the agent files its own top-up request when it runs low on ETH (off by default, `AGENT_TOPUP=bloxchain`), and the owner approves or cancels it on the **Approvals** page with one wallet signature.

**Architecture**

- **Account:** a `BasicAccount` clone minted by the official `BasicFactory` (`cloneBlox(owner, broadcaster, recovery, 86400)`), from the `createx-v1.1.0` catalog shipped in `@bloxchain/contracts` 2.0.0 (`official-deployed-addresses.json`). Built with `@bloxchain/sdk` 2.0.2. Both are the latest on npm.
- **Roles:** owner = the lab manager (also owns `invoka.eth`); broadcaster and recovery = separate test wallets; `INVOKA_BUYER_AGENT` = a runtime role with one wallet, the agent, holding only `EXECUTE_TIME_DELAY_REQUEST` on `executeWithTimeLock` and on `__bloxchain_native_transfer__()`.
- **Approval:** the owner holds approve/cancel on native transfers. Direct approval (`approveTimeLockExecution`) waits for the 1-day timelock (`BasicAccount.MIN_TIME_LOCK_PERIOD`; shorter reverts `InvalidTimeLockPeriod`). An owner-signed EIP-712 approval relayed by the broadcaster (`approveTimeLockExecutionWithMetaTx`) is not time-bound: it takes two keys.
- **Agent flow:** the top-up is 0.0003 ETH ([particle.ts](../web/src/lib/particle.ts)), enough for one 0.50 USDC funding swap. Once approved, the agent uses the ETH for gas and to buy USDC on Uniswap before paying with x402.
- **In the app:** with `AGENT_TOPUP=bloxchain`, the paid run ([`/api/run`](../web/src/app/api/run/route.ts#L174)) checks the agent's ETH after the payment step. Below `AGENT_TOPUP_BELOW_ETH` (default 0.0006), the agent [files the top-up request itself](../web/src/lib/particle-topup.ts#L61) with its own key, and the run shows it as a step with the tx link. It keeps at most one open request (it reads the account's pending list, which its role may read), and then shows "still waiting" instead of filing again. Nobody funds the agent freely; the lab manager approves each top-up. It is off by default, and a failure here never fails or blocks a paid run.
- **Approvals page:** [`/approvals`](../web/src/app/approvals/page.tsx) lists the account's top-up requests, read live from its ledger: who asked, the amount, the payee, when, and when the timelock ends, then recent decisions. The run panel and the agent card link to it while a request is waiting. If the signed-in wallet is the account's owner (read on chain), each pending request has **Approve** and **Cancel**. The server [builds the Bloxchain meta-transaction](../web/src/lib/approvals.ts) with `createMetaTxParams` and `generateUnsignedMetaTransactionForExisting`, and checks its EIP-712 digest against `buildMetaTxTypedData`. The owner's wallet signs that typed data on Base Sepolia, with no gas. The server then relays it with the broadcaster key (`approveTimeLockExecutionWithMetaTx` or `cancelTimeLockExecutionWithMetaTx`). Before relaying, it checks that the session is the owner, the request is pending, the signature recovers to the owner, and, for an approval, that the request pays the agent that asked, that this agent holds the buyer-agent role, and that it asks for at most 0.0003 ETH. It simulates, sends, waits for the receipt, and returns the tx link. Everyone else sees the list read-only. [`approvals-check.mjs`](../web/scripts/approvals-check.mjs) tests those routes against a running server.
- **Evidence:** [`particle-demo.mjs`](../web/scripts/particle-demo.mjs) runs each operator step, simulating before every send and logging every tx to [`bloxchain-base-sepolia.json`](../web/deployments/bloxchain-base-sepolia.json). [`verifyParticle`](../web/src/lib/particle.ts#L181) powers [/transparency](https://invoka-iota.vercel.app/sponsors) and `/api/sponsors`. It checks the account is an official clone (factory `isClone` plus EIP-1167 code), reads the request back from the account's ledger, checks the rejected tx has the same calldata from another wallet, and [replays each rejection](../web/src/lib/particle.ts#L95) at the prior block to decode `NoPermission(sender)`. It [checks the owner's approval](../web/src/lib/particle.ts#L162) from its receipt: the call is the owner's direct approval or carries the owner as signer, and the account's own `TransactionEvent` marks that ledger entry `COMPLETED`. It also [reads the agent role's policy](../web/src/lib/particle.ts#L121) and any open requests from the account. [`particle-verify.mjs`](../web/scripts/particle-verify.mjs) runs that check locally, plus negative cases (swapped hashes, the wrong account, a request or a reverted tx passed as the approval).

| Base Sepolia (84532) | Address |
| --- | --- |
| Governed account (BasicAccount clone) | [`0x2543e58D3a0BD8c107EB167eF63df8Def3857349`](https://sepolia.basescan.org/address/0x2543e58D3a0BD8c107EB167eF63df8Def3857349) |
| BasicFactory (official) | [`0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`](https://sepolia.basescan.org/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8) |
| BasicAccount implementation (official) | [`0xcD82b509a099B69e612eBC8c20bBe9f900b17402`](https://sepolia.basescan.org/address/0xcD82b509a099B69e612eBC8c20bBe9f900b17402) |
| Owner (lab manager) | `0x3bcb88c92F45035b401F592534f766E7aEdD3535` |
| Agent (`concierge.invoka.eth`) | `0xa888841a5eF670Fe103BD050a6386800daAA8A94` |
| Broadcaster / recovery (test wallets) | `0x26aef5c4281b6283Eb3c4eBB8032F495B6b6428F` / `0xAB8E5D4142CAfdF068411bB69201A1885f6427F3` |
| Outsider (no role) | `0x5B992D828d96ead4f7af54cB0E1a62681e733a11` |

| Step | Result | Tx |
| --- | --- | --- |
| Owner mints the account through the official factory | success | [`0xb658e84f…`](https://sepolia.basescan.org/tx/0xb658e84f669d97597aa8e491e5501ba69821b0c0311ebff9e237ed4744f22456) |
| Owner funds the account's budget (0.0015 ETH) | success | [`0xe1c7c524…`](https://sepolia.basescan.org/tx/0xe1c7c524bbceca79a221ede6cd9ddc7c535414bb3a5592d14578fc8db58a1f57) |
| Owner-signed role batch, relayed by the broadcaster (ledger #1) | success, inner `COMPLETED` | [`0xfe0de320…`](https://sepolia.basescan.org/tx/0xfe0de320181bf1a9fb8cc1d2976ebe902bd3aa79b602000609cd05a34ee39607) |
| **Allowed:** the agent requests 0.0003 ETH to itself (ledger #2, pending the owner) | success | [`0x93131628…`](https://sepolia.basescan.org/tx/0x931316281ef7b44cf4b3778a507d2435f9850eae39895089fa6e6d7c4182fac3) |
| **Rejected:** the outsider sends the identical call | reverted `NoPermission` | [`0x41af480e…`](https://sepolia.basescan.org/tx/0x41af480ec19b8862170203f7506cd93cfdcf89b2604de2ae209204e5d5f1c607) |
| **Rejected:** the agent tries to approve its own request | reverted `NoPermission` | [`0x52a628f2…`](https://sepolia.basescan.org/tx/0x52a628f29bdae15d800a5636fbd72975d91077894f271f86bdc68ad942729ae4) |
| **Approved:** the owner signs the approval of #2, the broadcaster relays it; the account pays the agent 0.0003 ETH (ledger #2 `COMPLETED`) | success | [`0xdb83150e…`](https://sepolia.basescan.org/tx/0xdb83150e729ac4f821001140168041c2ca32dbab8edc2d66535c0758782c4de4) |
| **Allowed, from the app:** `particle-topup.ts` files the agent's next top-up (ledger #3, pending the owner) | success | [`0x4dbef2cb…`](https://sepolia.basescan.org/tx/0x4dbef2cbf6fef27fe61eae70cacdbbaf89c526fa9f00195f53e0016cb075ccd0) |
| **Allowed:** the agent requests another 0.0003 ETH (ledger #4), to test the Approvals page | success | [`0xf923947e…`](https://sepolia.basescan.org/tx/0xf923947eca976f1169457edba824453f9167a73bb89f01aed369e28775d830c1) |
| **Approved through the Approvals page's server route:** owner-signed typed data, checked by `/api/approvals/relay` and relayed by the broadcaster; the account pays the agent 0.0003 ETH (ledger #4 `COMPLETED`) | success | [`0xb3884403…`](https://sepolia.basescan.org/tx/0xb3884403606440e48d92f1f70072af4388aa1413f9c46af9e49239e446c6eee3) |

Setup txs (bridge from Sepolia and gas for the test wallets) are in the deployment log. The approval moved exactly 0.0003 ETH: the agent's balance rose by 0.0003 ETH and the account's fell by 0.0003 ETH in block 67336232. The approval of #4 went through the Approvals page's own server route and paid the agent exactly 0.0003 ETH in block 67456399. The same check refused a non-owner session, a signature from another wallet and tampered signed parameters, and it dry-ran a signed cancel. Request #3 is left open so the owner can approve it live on the Approvals page (or `approve --id 3 --meta --send`). Its direct approval opens at 2026-12-05 13:06:27 UTC.

**Setup and checks** (from `web/`). `particle-verify.mjs` needs no keys. The operator steps load the owner, agent and test-wallet keys from env files and print addresses only. See the [sponsor runbook](sponsor-demo.md#operator-sequence-bloxchain-base-sepolia).

```bash
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/particle-verify.mjs     # the /transparency check, locally
node --env-file=.env --env-file=../ens/.env --env-file=.env.bloxchain scripts/particle-demo.mjs status
node --env-file=.env --env-file=../ens/.env --env-file=.env.bloxchain scripts/particle-demo.mjs approve --id 3 --meta   # simulate; add --send
# Approvals routes against a running server (same SESSION_SECRET in both); refusals and dry runs, --send approves request N
SESSION_SECRET=... node --env-file=../ens/.env --env-file=.env.bloxchain scripts/approvals-check.mjs --url http://localhost:3000 --id N
```

Vercel: `BLOXCHAIN_DEMO_ACCOUNT`, `BLOXCHAIN_ALLOWED_TX`, `BLOXCHAIN_REJECTED_TX` and the optional `BLOXCHAIN_SELF_APPROVAL_TX` and `BLOXCHAIN_APPROVAL_TX` take the account and tx hashes above (`particle-verify.mjs` prints them). Set `AGENT_TOPUP=bloxchain` to let the app's agent file its own top-up requests. The Approvals page needs `BLOXCHAIN_BROADCASTER_KEY`, the account's broadcaster test key, as a server-only secret. Locally, copy it from `web/.env.bloxchain` into `web/.env`; on Vercel, add it as a sensitive variable. Without it the page stays read-only. Feedback for the Bloxchain team is in [FEEDBACK.md](../FEEDBACK.md#bloxchain).

**Limits.** The agent's role limits who may request and which action, not the payee or the amount: Bloxchain 1.1.0 cannot whitelist native-transfer payees. So Invoka checks each request before relaying an approval: the Approvals page's server and `particle-demo.mjs approve` both refuse one that does not pay the agent itself, or that asks for more than 0.0003 ETH. The 1-day timelock is the template's minimum. The owner approves by signature, which skips the wait but still takes the owner's key and the broadcaster's relay. The keys are testnet keys. The broadcaster key also sits on the server, but it can only relay what the owner signed.

## How it works

```
                 ENS (Sepolia, ENSv2)
   invoka.eth                    xyz.invoka.services = gcms-profile,gcms-identify,gcms-compare,ld50-fit,explain-tx
   ├─ gcms-profile.invoka.eth    description, agent-context, agent-endpoint[mcp], code hash, reports URL …
   ├─ …                          (one name per service)
   ├─ concierge.invoka.eth       the house buyer agent
   ├─ agents.invoka.eth          users' own buyer agents: <label>.agents.invoka.eth
   └─ market.invoka.eth          third-party services: <label>.market.invoka.eth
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
3. **Check.** A client can read a service's track record (`xyz.invoka.reports`: past runs with input and result hashes).
4. **Pay (x402), after four checks.** The buyer agent calls the run URL. A paid service answers **HTTP 402** with a
   `PAYMENT-REQUIRED` header: amount, token, network and the address to pay. Before signing, the agent checks that
   (1) the name resolves to a payee, price and token, (2) the code hash on ENS (`xyz.invoka.code`) equals the hash the
   service reports for its running code, (3) the 402's price, payee, network and token equal the ENS records
   (`xyz.invoka.price`, `addr`, `xyz.invoka.payment`), and (4) the price is within its cap. Any failure: it signs
   nothing and shows the ENS value next to the service's value (`web/src/lib/trust.ts`, identical to `ens/src/trust.ts`;
   the web app, CLI, MCP and A2A all use it). For third-party services the code hash is the seller's declaration.
   Otherwise it signs an EIP-3009 USDC authorization and retries with a `PAYMENT-SIGNATURE` header.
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
| `agent-endpoint[a2a]` | `https://api…/services/gcms-profile/.well-known/agent-card.json` (A2A Agent Card) | AI agents (ENSIP-26, draft; [A2A](https://a2a-protocol.org)) |
| `xyz.invoka.service` | `{"v":1,"input":"mzML","files":"1","run":"https://api…/run-from-urls"}` | clients |
| `xyz.invoka.code` | SHA-256 of the analysis code | verification |
| `xyz.invoka.reports` | `https://api…/services/gcms-profile/reports` | track record |
| `xyz.invoka.price` | `0.50 USDC` | payment |
| `xyz.invoka.payment` | `{"protocol":"x402","network":"eip155:84532","chain":84532,"token":"0x036C…CF7e","symbol":"USDC","decimals":6}` | payment |
| `addr` (ETH address) | the address that receives payments (services) or pays them (the buyer agent) | payment |
| `payment-preference` (data record) | USDC on Base Sepolia as an ERC-7930 address: `0x0001000003014a3414036cbd…dcf7e` | payment ([ENSIP-31](https://docs.ens.domains/ensip/31), via [ENSIP-24](https://docs.ens.domains/ensip/24) data records) |
| `addr(2147568180)` | the payee on Base Sepolia (chain 84532) | payment ([ENSIP-11](https://docs.ens.domains/ensip/11)) |
| `agent-registration[0x0001000003aa36a7148004a818…][11577]` | `1`: this name is ERC-8004 agent #11577 | identity ([ENSIP-25](https://docs.ens.domains/ensip/25)) |
| `xyz.invoka.last-purchase` | the buyer agent's latest paid run, written by the agent's own key | track record (Enhanced Access Control) |

The parent name holds `description`, `url`, `agent-endpoint[mcp]`, `xyz.invoka.services` (the list of services), `xyz.invoka.agents` (the buyer agent) and `xyz.invoka.market` (`market.invoka.eth`, where third-party services are listed).

All records are written on the parent's **Permissioned Resolver** (ENSv2). Each agent is also a registered ENSv2 name in the parent's own subname registry, owned by the wallet it resolves to (see [ENSv2 agents: proof for judges](#ensv2-agents-proof-for-judges)).

## Live on Sepolia

| | |
| --- | --- |
| Parent name | [`invoka.eth`](https://sepolia.app.ens.domains/invoka.eth), owner `0x3bcb88c92F45035b401F592534f766E7aEdD3535` |
| Services | `gcms-profile.invoka.eth`, `gcms-identify.invoka.eth`, `gcms-compare.invoka.eth`, `ld50-fit.invoka.eth`, `explain-tx.invoka.eth` |
| Buyer agent | `concierge.invoka.eth` |
| Users' agents | `<label>.agents.invoka.eth` |
| Third-party services | `<label>.market.invoka.eth` (registry [`0x5E2c…DE9b`](https://sepolia.etherscan.io/address/0x5E2c48AE7929d4eE541720803477A6Cf48C2DE9b), resolver [`0xab5b…c4c7`](https://sepolia.etherscan.io/address/0xab5b0DF9A9Db8312E08Bc5E7A6FcabBF144fC4c7)) |
| Subname registry (ENSv2 UserRegistry) | [`0xBb4a72aae6E70C63bd5c273dA1A938e48d2b23ce`](https://sepolia.etherscan.io/address/0xBb4a72aae6E70C63bd5c273dA1A938e48d2b23ce) |
| Resolver (ENSv2 Permissioned Resolver) | [`0x4B568140aA27D223065e61163f4127F73c9D1Fdf`](https://sepolia.etherscan.io/address/0x4B568140aA27D223065e61163f4127F73c9D1Fdf) (its transactions are the record writes) |

After the first publish on December 5, 2026 (UTC), `pnpm --dir ens verify` passed every on-chain check: registry, ownership, resolver entries, code hash, ERC-8004 links both ways, ENSIP-31 and ENSIP-11 records, and the agent's setter grant. Its other checks fetch the live site, so rerun it after each deploy: the live site must run the code whose hash is on ENS, with `ENS_PARENT_NAME=invoka.eth`. The buyer agent's last purchase appears after its first paid run under `invoka.eth`.

## ENSv2 agents: proof for judges

Every agent is a real ENSv2 name with an on-chain ERC-8004 identity, ENSIP-31 payment preferences, and one record that the agent writes with its own key. To check all of it from the chain and the live site:

```bash
cd ens && pnpm install
pnpm verify     # name → registry → records → endpoints → code hash → ERC-8004 → payment
pnpm snapshot   # every record, and where each name resolves from
pnpm a2a-call gcms-profile.invoka.eth sample   # find the A2A card on ENS, run the free sample over A2A
```

| Name | Role | Name owner | ERC-8004 agent | Paid in |
| --- | --- | --- | --- | --- |
| `gcms-profile.invoka.eth` | service, 0.50 USDC | payee `0x3bcb…3535` | #11577 | USDC on Base Sepolia (x402) |
| `gcms-identify.invoka.eth` | service, 1.00 USDC | payee `0x3bcb…3535` | #11578 | USDC on Base Sepolia (x402) |
| `gcms-compare.invoka.eth` | service, 1.00 USDC | payee `0x3bcb…3535` | #11579 | USDC on Base Sepolia (x402) |
| `ld50-fit.invoka.eth` | service, 0.50 USDC | payee `0x3bcb…3535` | #11675 | USDC on Base Sepolia (x402) |
| `explain-tx.invoka.eth` | service, 0.05 USDC | payee `0x3bcb…3535` | #11680 | USDC on Base Sepolia (x402) |
| `concierge.invoka.eth` | buyer agent | the agent's wallet `0xa888…8A94` | #11580 (agent wallet signed by itself) | pays the services |

What each piece shows:

- **ENSv2 subnames.** `invoka.eth` points to its own [UserRegistry](https://sepolia.etherscan.io/address/0xBb4a72aae6E70C63bd5c273dA1A938e48d2b23ce) (deployed through the ENSv2 VerifiableFactory). Each agent is registered there, owned by the wallet it resolves to, with the parent's resolver. The parent keeps all registry roles.
- **ERC-8004 identity, linked both ways ([ENSIP-25](https://docs.ens.domains/ensip/25)).** Each agent is registered in the ERC-8004 [Identity Registry](https://sepolia.etherscan.io/address/0x8004A818BFB912233c491871b3d84c89A494BD9e). Its registration file is stored on chain as a `data:` URI and lists the ENS name as a service. Each ENS name carries `agent-registration[<registry>][<id>] = 1`. The buyer agent's ERC-8004 wallet is its paying wallet, set with its own EIP-712 signature. Agents #11577 to #11580 were first registered for an earlier test name; their files were rewritten for the `invoka.eth` names, so no identity points to the old names.
- **Payment preferences ([ENSIP-31](https://docs.ens.domains/ensip/31)).** Each service has a `payment-preference` data record for USDC on Base Sepolia and its Base Sepolia address (ENSIP-11). They agree with `xyz.invoka.payment`, which the x402 flow uses. `pnpm describe <name>` and the ENS MCP server return both, parsed.
- **Enhanced Access Control.** The owner granted the buyer agent's address the right to set only `xyz.invoka.last-purchase` (`grantSetterRoles`). The agent writes its last purchase with its own key: from the CLI, from the web app's `recordPurchaseOnEns`, and automatically after a paid A2A run. `pnpm delegate` simulates the agent trying to change a price or a description: both revert with `EACUnauthorizedAccountRoles`. `verify` checks that the recorded purchase is a real USDC transfer on Base Sepolia, at the price and payee on ENS.
- **A2A.** Each service serves an A2A 1.0 Agent Card at `/services/{label}/.well-known/agent-card.json` and a JSON-RPC endpoint at `/services/{label}/a2a`. Over A2A a client can get a quote, run the service, and pay with x402 (the A2A x402 extension), through the same verify, run, settle path as the HTTP API. `pnpm a2a-call <name>` is an A2A client that finds the card through `agent-endpoint[a2a]` on ENS, checks the payment request against the ENS price and payee, and pays. Each service's ERC-8004 file lists the same card.
- **Dry run first.** Each step is a command (`subnames`, `erc8004`, `standards`, `delegate`, `agent-record`, `user-agents`) that simulates its transactions against Sepolia (`eth_simulateV1`), shows every record before and after, and only broadcasts with `--send`. Re-running any of them now finds nothing to send.

All transactions (also in [ens/deployments/sepolia.json](../ens/deployments/sepolia.json)), December 5, 2026:

| # | Step | Transaction |
| --- | --- | --- |
| 1 | Deploy `invoka.eth`'s Permissioned Resolver `0x4B56…1Fdf` | [0x2070394f…](https://sepolia.etherscan.io/tx/0x2070394ff894d572548eacb91e01305a6652c807cc802772baffa32570f7742b) |
| 2 | Set it as `invoka.eth`'s resolver | [0x0faa59d4…](https://sepolia.etherscan.io/tx/0x0faa59d4005d9c12c5c8e66015fc9b49f0c964cc5b57d7193ca639c75ac99e97) |
| 3–5 | 59 records: the parent, the 4 services, the buyer agent (3 resolver `multicall`s) | [0xd12ff154…](https://sepolia.etherscan.io/tx/0xd12ff1546d62eb0f2e3e112020bae74c55cbde910e3f6b116df757ef68b51d0e), [0xf92cef46…](https://sepolia.etherscan.io/tx/0xf92cef464e97389ca59dd0ee038e60233421f6e6dc595a10994427f8346c7867), [0x43fea431…](https://sepolia.etherscan.io/tx/0x43fea431bf3b61a8d550deb90294828b6e8fc84ca7b77358fd3e34159cf54f42) |
| 6 | Deploy the subname registry `0xBb4a…23ce` (owner gets all roles) | [0xdf71775a…](https://sepolia.etherscan.io/tx/0xdf71775ac4359eba26d9472f45efc0b4a1469263574babd02eb160a39f300d53) |
| 7 | Register `gcms-profile.invoka.eth` | [0x901ed8eb…](https://sepolia.etherscan.io/tx/0x901ed8ebc3a2535562a8b7fe1d3223d042868ecd2801f7b7f749ad6c1600c524) |
| 8 | Register `gcms-identify.invoka.eth` | [0xdf918da9…](https://sepolia.etherscan.io/tx/0xdf918da9e3ec0193493d961ea9df8494b4ea2ab4047cadf8b32e8b0f13697f8a) |
| 9 | Register `gcms-compare.invoka.eth` | [0x2b418344…](https://sepolia.etherscan.io/tx/0x2b4183442ee1a2ce32f5dfe2b1d06c69892fc04a154de8800e9227824c4335f4) |
| 10 | Register `ld50-fit.invoka.eth` | [0x6398a856…](https://sepolia.etherscan.io/tx/0x6398a856cb1a2fd9a6865339c4f74efe9459f44d03b688ac53edc6b0ecc1efda) |
| 11 | Register `concierge.invoka.eth`, owned by the agent's wallet | [0x661ea39e…](https://sepolia.etherscan.io/tx/0x661ea39e9da77dd73026c4606ce326151e60522c3ffcd3b242ba10b96a090bf2) |
| 12 | Set the registry's parent to `invoka.eth` | [0x31517ecc…](https://sepolia.etherscan.io/tx/0x31517ecc914e8f0d105b1eb6e57be829da704955b043879c9689cb1932b57c30) |
| 13 | Point `invoka.eth` at the subname registry | [0x46629456…](https://sepolia.etherscan.io/tx/0x46629456e82370c7b28df0f00a89391b5543affef64aa450baf9485d72e8201e) |
| 14 | ERC-8004: agent #11577's file now names `gcms-profile.invoka.eth` | [0x6041d627…](https://sepolia.etherscan.io/tx/0x6041d6274b2dc7aa9795013ab3cfb773b07634d7dd72c87c2f5eb67948e12fd9) |
| 15 | ERC-8004: agent #11578 → `gcms-identify.invoka.eth` | [0xfdcf70a9…](https://sepolia.etherscan.io/tx/0xfdcf70a920fad01113d93aa7d1c68b3972d000cca32637174d043649aebb4584) |
| 16 | ERC-8004: agent #11579 → `gcms-compare.invoka.eth` | [0x9578157f…](https://sepolia.etherscan.io/tx/0x9578157f165d423f6bc714630c6dc8a97ccd1f8ebf416ee2a4250b26925c5d25) |
| 17 | ERC-8004: register `ld50-fit.invoka.eth` (another registration landed first, so it got #11675, not the predicted #11674) | [0xf2f1f840…](https://sepolia.etherscan.io/tx/0xf2f1f84082c3a6a8c695a2af06a55aebff315f5a1430fb13bc2295cc12956fec) |
| 18 | ERC-8004: agent #11580 → `concierge.invoka.eth` | [0x25e7e4ee…](https://sepolia.etherscan.io/tx/0x25e7e4ee060555b36c3cd0047a62732fadf544fa3968a933541d3461c7b6eb62) |
| 19 | ERC-8004: agent #11675's file fixed to its real id | [0xa7ccd148…](https://sepolia.etherscan.io/tx/0xa7ccd148e4e8ee05da8917aadf1c7e64c5f7b278ac6e8fe51a8b93e047fa9908) |
| 20 | 13 new records: ENSIP-25 links, ENSIP-31 preferences, Base Sepolia addresses | [0x69a820c4…](https://sepolia.etherscan.io/tx/0x69a820c4d1296318247c1f2540916c04fc0cbc5acf1b590c262915c996c50ec1) |
| 21 | Let the agent's key set only `xyz.invoka.last-purchase` | [0xd24ffd3e…](https://sepolia.etherscan.io/tx/0xd24ffd3e8daff6b0d03717c20b11e3c4a3dfb8e03e080a38df4d46fb650a047c) |
| 22–25 | `agents.invoka.eth`: its registry `0xFCaa…5C28`, the name, the registry's parent, a description (see [Your own agent](#your-own-agent)) | [registry](https://sepolia.etherscan.io/tx/0x6b0914f0ed51edc9b205c66e7bcd36607b8a9bacc1281bed1c2dbdcd30e19945), [name](https://sepolia.etherscan.io/tx/0xf19ec25b0c7fbff70c6c1b56dfd75c481cd73b5e5d842d82f8da671862916bd9), [parent](https://sepolia.etherscan.io/tx/0x889621e16d8402e5ca9059e903fc46a7031d21b50441199f8ea03b787d7f4b7b), [description](https://sepolia.etherscan.io/tx/0x64443777fde8a49e4d74851f7c294f024d67092dcc7be5218a8b82e8369e519f) |
| 26–30 | `market.invoka.eth`: its registry `0x5E2c…DE9b`, its own resolver `0xab5b…c4c7`, the name, the registry's parent, and `xyz.invoka.market` on the parent (see [docs/market.md](market.md)) | [registry](https://sepolia.etherscan.io/tx/0xe0581564bda396be61e553fddd767a72ad996b6e57e0f8a1de5725570c96e375) · [resolver](https://sepolia.etherscan.io/tx/0xec1527a8c4888caa148693a55f6b340d4c6ddcc5981cafea9c1b9f8cc9cef8bf) · [name](https://sepolia.etherscan.io/tx/0xd9bbd305451ad60987b36913f59a03e76bde9dee4f4f52004bef5e54e2d526fb) · [parent](https://sepolia.etherscan.io/tx/0x76841e2fca6ef2d2c6e79436a4ff8da10b1f295ee603ac74e14aebcfb850ec7f) · [pointer](https://sepolia.etherscan.io/tx/0x35d1caedd20fc78e3be4c39b63948a13c8b2625e27575726a435d13663fc2725) |
| 31 | `explain-tx.invoka.eth`'s 12 records, the roster with five services, the new code hash on every service | [0x1b42682d…](https://sepolia.etherscan.io/tx/0x1b42682db041cb34d8b27a70995e44910703f044a70d7efa20392d5b657aacbd) |
| 32 | Register `explain-tx.invoka.eth` | [0xed29f208…](https://sepolia.etherscan.io/tx/0xed29f2085ad7773f94affaf5340edc280021c081c54d5fe8c2a1859eb10d593b) |
| 33 | ERC-8004: register `explain-tx.invoka.eth` as agent #11680 | [0xacba7303…](https://sepolia.etherscan.io/tx/0xacba730394e24ec5a2210194a900939fcc244f040c29bf08c80758dc68f1b004) |
| 34 | `explain-tx.invoka.eth`'s ENSIP-25 link, ENSIP-31 preference and Base Sepolia address | [0x8237283a…](https://sepolia.etherscan.io/tx/0x8237283a30145cfd49a9e1aeffc01569471be92bbbc89d3810ab71d4706117a4) |
| 35 | The current code hash on every service (after the MS/MS and dose-response warnings) | [0x8c6ac860…](https://sepolia.etherscan.io/tx/0x8c6ac860468f1cde4eefc7af18493dcebb81726ad0ea0816ba74524214b60674) |

Before `invoka.eth` was registered, the same commands ran on a test parent name on December 4, including three paid runs recorded by the agent on ENS: x402 USDC transfers on Base Sepolia for [gcms-compare](https://sepolia.basescan.org/tx/0xe6929649383d8ec102bc196d967dd68343ae33c37adbc8b42c0cc411ef2d2e44), [gcms-identify](https://sepolia.basescan.org/tx/0x273a874c8e3c315464dfb199ce9a1d778114c224657b828bfaf13cd8cdfb205c) and [gcms-profile over A2A](https://sepolia.basescan.org/tx/0x98e503179461876253d294a2eecdecc0a4e9929bf73189836cd11065b0c8ea61) ([report](https://invoka-iota.vercel.app/reports/c51411953eb64e1e)). That log is kept as history in [ens/deployments/sepolia-labagents.json](../ens/deployments/sepolia-labagents.json). Details and limits are in [docs/ens-agents.md](ens-agents.md).

## Your own agent

By default one house agent, `concierge.invoka.eth`, pays for everyone. With `USER_AGENTS=1`, a signed-in user can create their own buyer agent from the "Your buyer agent" card in `/app`:

1. Pick a name, for example `my-lab`, and a limit per run (0.50, 1.00 or 2.00 USDC). The card checks on ENS that the name is free.
2. The server makes a new wallet for the agent and registers **`my-lab.agents.invoka.eth`**. The name is owned by the user's wallet. It resolves to the agent's wallet and holds the limit (`xyz.invoka.max-per-run`) and the ENSIP-31 payment preference.
3. The user funds the agent's address with test USDC on Base Sepolia ([Circle faucet](https://faucet.circle.com)), plus a little ETH only if they want it to buy USDC on Uniswap first.
4. From then on, the user's runs are paid by their own agent, never above its limit. After each paid run the agent writes the purchase to its own name with its own key.
5. **Withdraw** sends all its USDC and ETH back to the user's wallet.

How it stays safe:

- `agents.invoka.eth` has its own subname registry ([`0xFCaa6D66a293Fc19041d4E0B7BC452B983185C28`](https://sepolia.etherscan.io/address/0xFCaa6D66a293Fc19041d4E0B7BC452B983185C28)). The server's registrar wallet may only register new names there. It holds no role on `invoka.eth`'s registry or resolver, so it can never change the services or the house agent. A simulated attempt reverts.
- Each agent name has its own resolver. The user's wallet holds every role on it. The agent's key may set only `xyz.invoka.last-purchase`, and only on its own name, because the resolver serves only that name. The registrar keeps no role on it.
- The agent's key is made on the server and stored encrypted (AES-256-GCM with `AGENT_KEYS_SECRET`) in the app's private Blob store. It is never logged and no API returns it. One agent per wallet.
- Users without their own agent keep using the house agent. With `USER_AGENTS` unset, the app behaves exactly as before.

The whole flow (sign in, create the name, fund, one paid `gcms-profile` run, the agent's own record, withdraw) was tested end to end on December 4 through the local app with a throwaway wallet, under the earlier test parent name: the 0.50 USDC [settlement](https://sepolia.basescan.org/tx/0xa6bf32995c89ea0bb5337e1eaf60bb331af962846b51862a0b24d32465e8d33b) and the [withdrawal](https://sepolia.basescan.org/tx/0x88271e71cdfbd18f7e727a79908878d9ee7fba1a3e620d41505d47d0eb222795) are on Base Sepolia. On `invoka.eth` the namespace is live (transactions 22 to 25 above); no user agent has been created under it yet. `web/scripts/user-agent-e2e.mjs` repeats the test.

Details, the access-control checks and the limits are in [docs/ens-agents.md](ens-agents.md#per-user-agents).

## Repository layout

```
api/   Python (FastAPI). GC-MS analysis, services, reports, ENS record builder, MCP endpoint at /mcp
web/   Next.js. Lists services from ENS, shows their records and track record, runs them with uploads
ens/   TypeScript (viem). Publishes records to ENS; CLI and MCP server that find and call services by name
docs/  reference (this file), deployment, sponsor demo, ENS agents, AI agents, market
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
6. Optional: with `USER_AGENTS=1`, `AGENT_KEYS_SECRET` and `ENS_REGISTRAR_KEY` set, create your own agent from the
   "Your buyer agent" card (see [Your own agent](#your-own-agent)).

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

The agent runs in the web server ([web/src/lib/agent.ts](../web/src/lib/agent.ts)) and uses the same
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

Two ways, both in [docs/agents.md](agents.md):

- **Directory MCP server (`ens/`).** It finds services by ENS name, checks them and runs them. The agent needs no service URL:
  ```bash
  claude mcp add invoka -- pnpm --dir /path/to/invoka/ens mcp
  ```
  Tools: `find_services`, `describe_service`, `check_service` (the four checks, never pays), `run_service`, `call_service` (third-party services).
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
| POST | `/services/{label}/run-input` | Text-input services (explain-tx): `{"input": {"tx_hash": "0x…", "chain": "base"}, "goal": "...", "user": "0x…"}` → report. x402 when paid |
| POST | `/services/{label}/run-demo` | The bundled synthetic sample (free) |
| GET · POST | `/services/{label}/.well-known/agent-card.json` · `/services/{label}/a2a` | A2A Agent Card and JSON-RPC endpoint |
| POST | `/services/{label}/run-from-urls` | Run with `{"file_urls": [...], "goal": "...", "user": "0x…"}` → report (add `"include_result": true` for the full result). x402 when paid |
| GET | `/services/{label}/quote` | Price and the x402 requirements (`payment` is null when free) |
| GET | `/users/{address}/reports` | Every run done for a signed-in user (private, see below) |
| GET | `/services/{label}/reports` | Track record: run count and recent reports (public view) |
| GET | `/reports/{id}` · `/reports/{id}/result` | One report (public view unless private access) and its full result (private) |
| POST · GET | `/reports/{id}/ai-report` | Write (once) or read the AI report of a run (private) |
| GET | `/ens/records` | The records to publish on ENS |
| POST | `/mcp` | MCP (streamable HTTP) |
| GET | `/healthcheck` | Health |

**Who can read a run.** A hosted API, or one with `INVOKA_INTERNAL_API_SECRET` set, serves many
people, so a run's content is private: who asked (`user`), the question, file names, summary, full
result and AI report. Anyone gets the public view: service, time, code hash, input and result hashes,
and the payment (already public on chain), marked `"private": true`. The full report, the result,
the AI report and `/users/{address}/reports` need the `x-invoka-internal-token` header with that
secret; only the web app's server sends it, after checking that the signed-in wallet owns the run
(its `user`, or else the payer). The MCP tools `get_report` and `get_reports` return the public
view there too. A caller that pays directly gets the full report and result in the paid reply. A
local API with no secret serves the one person running it and returns everything. The bundled
sample is public everywhere.

Paid runs follow **x402 v2**. Without a `PAYMENT-SIGNATURE` header the reply is **HTTP 402** with a `PAYMENT-REQUIRED`
header (base64 JSON: `x402Version`, `resource`, `accepts: [{scheme: "exact", network: "eip155:84532", amount, asset, payTo, extra}]`);
the same object is in the body. `/run` answers 402 even with no files, so an agent can learn the price before uploading.
A paid reply carries `PAYMENT-RESPONSE` (base64 JSON with the settlement `transaction`). The same signature cannot pay twice.

## Add a new service

1. Add a `Service(...)` entry in `api/app/services.py` (label, title, description, file counts, price) and, if needed, its analysis code. If the code is in a new file, add it to the hashed files (see [ens-agents.md](ens-agents.md#code-hash)).
2. Deploy, then from `ens/`: `pnpm publish-records` (records, roster and the new code hash on every service), `pnpm subnames --send` (register the name), `pnpm erc8004 --send` (its ERC-8004 identity) and `pnpm standards --send` (ENSIP-25/31 records). Dry-run each first by leaving out `--send`; `publish-records` takes `--dry-run`.

## Status and known limits

- Invoka's services are registered ENSv2 names in `invoka.eth`'s own UserRegistry, owned by the owner. Third-party services are registered in `market.invoka.eth`'s registry and owned by each seller's wallet ([docs/market.md](market.md)).
- `agent-context` and `agent-endpoint[...]` follow ENSIP-26, which is still a draft.
- Reports are stored as files on the API host. They prove what the service *says* it ran (hashes), not who ran it. Signing reports and recording them on chain is the next step.
- `run-from-urls` downloads any public URL it is given. Before a public deployment, limit file size (`MAX_DOWNLOAD_MB`) and block private network addresses.
- Payments are EIP-3009 authorizations settled by the x402 facilitator only after a run succeeds, so a failed run costs nothing. There is no escrow or refund after settlement. Payments are tracked as files on the API host.

## Publishing under another parent name

The parent name is not hard-coded. To publish the same services under another name (a test name, or your own lab's name):

- Set `ENS_PARENT_NAME` in `api/.env`, `ens/.env` and `web/.env.local`.
- Run `pnpm publish-records` in `ens/` with the wallet that owns that name.

The record key prefix `xyz.invoka` is defined as `RECORD_PREFIX` in `api/app/services.py`, `ens/src/config.ts` and `web/src/lib/ens.ts`. Keep those three in sync if it ever changes.

## License

MIT. See [LICENSE](../LICENSE).
