import { createPublicClient, fallback, http, parseAbi, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";

export const labChain = baseSepolia;
export const labClient = createPublicClient({
  chain: labChain,
  transport: fallback([
    http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 3500, retryCount: 0 }),
    http("https://base-sepolia-rpc.publicnode.com", { timeout: 3500, retryCount: 0 }),
  ], { retryCount: 0 }),
});

export const ANALYSIS_PRICE = BigInt(500_000); // 0.50 test USDC, six decimals
export const MAX_FUNDING_WEI = BigInt(300_000_000_000_000); // 0.0003 test ETH
const FACTORY = "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24";
const QUOTER = "0xc5290058841028f1614f3a6f0f5816cad0df5e27";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const FEES = [100, 500, 3000, 10000];
const poolAbi = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const quoteAbi = parseAbi([
  "function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountIn,uint160,uint32,uint256)",
]);

/** Read-only exact-output quote. The job's cap excludes the cost of executing transactions. */
export async function quoteAnalysis() {
  const blockNumber = await labClient.getBlockNumber({ cacheTime: 0 });
  const quotes = await Promise.allSettled(FEES.map(async (fee) => {
    const pool = await labClient.readContract({
      address: FACTORY, abi: poolAbi, functionName: "getPool", args: [WETH, USDC, fee], blockNumber,
    });
    if (pool === zeroAddress) return null;
    const { result: [amountIn] } = await labClient.simulateContract({
      address: QUOTER, abi: quoteAbi, functionName: "quoteExactOutputSingle", blockNumber,
      args: [{ tokenIn: WETH, tokenOut: USDC, amount: ANALYSIS_PRICE, fee, sqrtPriceLimitX96: BigInt(0) }],
    });
    return amountIn > BigInt(0) ? { pool, fee, amountIn } : null;
  }));
  const best = quotes.flatMap((quote) => quote.status === "fulfilled" && quote.value ? [quote.value] : [])
    .sort((a, b) => a.amountIn < b.amountIn ? -1 : a.amountIn > b.amountIn ? 1 : 0)[0];
  if (!best) throw new Error("No pool returned a usable testnet quote.");
  return {
    chainId: labChain.id, block: blockNumber.toString(), pool: best.pool, quoter: QUOTER,
    wethWei: best.amountIn.toString(), testUsdcUnits: ANALYSIS_PRICE.toString(),
    capWei: MAX_FUNDING_WEI.toString(), withinBudget: best.amountIn <= MAX_FUNDING_WEI,
  };
}
