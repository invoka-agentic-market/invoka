// Checks the buyer agent's Uniswap funding step (src/lib/swap.ts) on Base Sepolia.
//
//   cd web
//   node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/uniswap-check.mjs          # sends nothing
//   node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/uniswap-check.mjs --send   # + ONE real test swap
//
// Without --send it runs the funding rules, a live quote, an eth_call simulation of the exact
// swap transaction and the guard paths of fundPayment. Nothing is sent and nothing is paid.
// With UNISWAP_API_KEY set it also prints the Uniswap Trading API quote for the same purchase.
// --send buys --usdc (default 0.50) USDC for the agent through fundPayment, the same code the
// app runs before an x402 payment. It makes no x402 payment.
// The key comes from the environment (AGENT_PRIVATE_KEY) and is never printed. Needs Node 22.18+.
import assert from "node:assert/strict";
import { register } from "node:module";
import { decodeFunctionResult, formatEther, formatUnits, getAddress, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

register("./ts-paths.mjs", import.meta.url);
const {
  amountToBuy, bestExactOutputQuote, erc20Abi, fundingMode, fundingSwapCall, labClient, maxEthIn, MAX_FUNDING_WEI,
  routerAbi, SLIPPAGE_BPS, tradingApiQuote, UNISWAP, USDC,
} = await import("../src/lib/sponsor-chain.ts");
const { fundPayment, FundingError, FUNDING_NETWORK } = await import("../src/lib/swap.ts");

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const send = args.includes("--send");
const usdcAmount = parseUnits(option("--usdc") ?? "0.50", 6);
const raw = (process.env.AGENT_PRIVATE_KEY || "").trim();
const account = raw ? privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`) : null;
if (!account) throw new Error("Run with --env-file=.env: the check needs the buyer agent (AGENT_PRIVATE_KEY).");
const agent = account.address;
const n = (v) => BigInt(v);

// 1. Funding rules (pure).
assert.equal(fundingMode(undefined), "auto");
assert.equal(fundingMode(" SWAP "), "swap");
assert.equal(fundingMode("off"), "off");
assert.equal(fundingMode("anything else"), "auto");
assert.equal(amountToBuy("auto", n(16_000_000), n(500_000)), n(0), "auto: enough USDC, no swap");
assert.equal(amountToBuy("auto", n(200_000), n(500_000)), n(300_000), "auto: buys only the shortfall");
assert.equal(amountToBuy("auto", n(0), n(1_000_000)), n(1_000_000));
assert.equal(amountToBuy("swap", n(16_000_000), n(500_000)), n(500_000), "swap: always buys the full price");
assert.equal(amountToBuy("off", n(0), n(500_000)), n(0), "off: never swaps");
assert.equal(amountToBuy("swap", n(0), n(0)), n(0), "nothing to pay, nothing to buy");
assert.equal(SLIPPAGE_BPS, n(100));
assert.equal(maxEthIn(n(10_000)), n(10_100), "1% slippage");
assert.equal(maxEthIn(n(10_001)), n(10_102), "rounds up");
assert.ok(maxEthIn((MAX_FUNDING_WEI * n(100)) / n(101)) <= MAX_FUNDING_WEI && maxEthIn(MAX_FUNDING_WEI) > MAX_FUNDING_WEI, "cap edge");
for (const address of [UNISWAP.factory, UNISWAP.quoterV2, UNISWAP.swapRouter02, UNISWAP.weth, USDC]) assert.equal(getAddress(address), address);
console.log("✓ funding rules: modes, shortfall, slippage, cap, checksummed addresses");

// 2. The router is the official one: its factory and WETH9 match the Uniswap v3 deployment.
const routerInfo = [
  { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "WETH9", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
];
const [factory, weth9] = await Promise.all(["factory", "WETH9"].map((functionName) =>
  labClient.readContract({ address: UNISWAP.swapRouter02, abi: routerInfo, functionName })));
assert.equal(factory, UNISWAP.factory);
assert.equal(weth9, UNISWAP.weth);
console.log(`✓ SwapRouter02 ${UNISWAP.swapRouter02}: factory and WETH9 match`);

// 3. Live quote: the cheapest pool for exactly this much USDC.
const quote = await bestExactOutputQuote(USDC, usdcAmount);
const maxIn = maxEthIn(quote.amountIn);
console.log(`✓ quote at block ${quote.block}: ${formatUnits(usdcAmount, 6)} USDC costs ${formatEther(quote.amountIn)} ETH ` +
  `(pool ${quote.pool}, fee ${quote.fee / 10000}%); sends at most ${formatEther(maxIn)} ETH, cap ${formatEther(MAX_FUNDING_WEI)}`);
assert.ok(maxIn <= MAX_FUNDING_WEI, "quote plus slippage must fit the cap");

// 3b. Optional: the Uniswap Trading API's quote for the same purchase (needs UNISWAP_API_KEY; read-only).
assert.equal(await tradingApiQuote(USDC, usdcAmount, agent, ""), null, "no key, no API call");
if (process.env.UNISWAP_API_KEY?.trim()) {
  try {
    const api = await tradingApiQuote(USDC, usdcAmount, agent);
    console.log(`✓ Trading API (${api.routing}): ${formatEther(BigInt(api.amountIn))} ETH for ${formatUnits(BigInt(api.amountOut), 6)} USDC` +
      `${api.routeString ? ` via ${api.routeString}` : ""}, block ${api.blockNumber ?? "?"}, request ${api.requestId}`);
  } catch (err) {
    console.log(`✗ Trading API quote failed (the swap does not depend on it): ${err.message}`);
  }
} else {
  console.log("  Trading API quote skipped: set UNISWAP_API_KEY to compare it with QuoterV2");
}

// 4. Simulate the exact transaction the agent would send (eth_call: nothing is sent).
const [eth, usdc] = await Promise.all([
  labClient.getBalance({ address: agent }),
  labClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent] }),
]);
console.log(`  agent ${agent}: ${formatEther(eth)} ETH, ${formatUnits(usdc, 6)} USDC`);
const call = fundingSwapCall({
  tokenOut: USDC, amountOut: usdcAmount, fee: quote.fee, recipient: agent, maxIn,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
});
const funded = eth > maxIn;
const { result } = await labClient.simulateContract({
  account: agent, address: call.address, abi: routerAbi, functionName: "multicall", args: call.args, value: call.value,
  // With too little ETH, simulate as if the agent held some (a state override; nothing is sent).
  ...(funded ? {} : { stateOverride: [{ address: agent, balance: maxIn * n(10) }] }),
});
const simulatedIn = decodeFunctionResult({ abi: routerAbi, functionName: "exactOutputSingle", data: result[0] });
assert.ok(simulatedIn > n(0) && simulatedIn <= maxIn, "the swap takes at most the ETH sent");
console.log(`✓ simulated multicall(exactOutputSingle, refundETH): takes ${formatEther(simulatedIn)} ETH for ` +
  `${formatUnits(usdcAmount, 6)} USDC${funded ? "" : " (with a simulated ETH balance: the agent has too little ETH to send it)"}`);

// 5. fundPayment's guards. Each case stops before anything could be sent.
const pay = (amount, network = FUNDING_NETWORK, asset = USDC) => fundPayment({ network, asset, amount: String(amount) });
const refused = (pattern) => (err) => err instanceof FundingError && pattern.test(err.message);
process.env.AGENT_FUNDING = "off";
assert.equal(await pay(usdcAmount), null);
process.env.AGENT_FUNDING = "auto";
assert.equal(await pay(usdcAmount, "eip155:1"), null);
if (usdc >= usdcAmount) assert.equal(await pay(usdcAmount), null, "auto: enough USDC, no swap");
process.env.AGENT_FUNDING = "swap";
await assert.rejects(pay(usdcAmount, "eip155:1"), refused(/Base Sepolia only/));
await assert.rejects(pay("-1"), refused(/invalid token or amount/));
await assert.rejects(pay(usdcAmount, FUNDING_NETWORK, "0x1234"), refused(/invalid token or amount/));
// An amount whose quote is surely above the cap (whatever AGENT_MAX_SWAP_ETH is), so this can never send.
const overCap = usdcAmount * (MAX_FUNDING_WEI / quote.amountIn + n(2));
await assert.rejects(pay(overCap), refused(/above the agent's swap cap/));
// Only with exactly 0 ETH: then the ETH guard must stop the swap (it can never send).
if (eth === n(0)) await assert.rejects(pay(usdcAmount), refused(/holds 0 ETH\. Nothing was paid\./));
console.log("✓ fundPayment: off, auto, other networks, malformed requests, over the cap" + (eth === n(0) ? ", no ETH" : ""));

// 6. Optional: one real test swap through fundPayment (no x402 payment).
if (send) {
  if (!funded) {
    throw new Error(`Not sent: the agent holds ${formatEther(eth)} ETH and needs more than ${formatEther(maxIn)} ETH plus gas on Base Sepolia.`);
  }
  process.env.AGENT_FUNDING = "swap";
  const swap = await fundPayment({ network: FUNDING_NETWORK, asset: USDC, amount: usdcAmount.toString() });
  const after = await labClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent] });
  console.log(`✓ swap ${swap.tx} in block ${swap.block}: paid ${formatEther(BigInt(swap.amountIn))} ETH ` +
    `(quoted ${formatEther(BigInt(swap.quotedIn))}, sent at most ${formatEther(BigInt(swap.maxIn))}); ` +
    `USDC ${formatUnits(usdc, 6)} → ${formatUnits(after, 6)}\n  ${swap.link}`);
}
