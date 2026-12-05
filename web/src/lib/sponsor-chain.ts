/**
 * Uniswap v3 on Base Sepolia: quotes and swap calls for the buyer agent.
 *
 * Addresses are the official deployments from
 * https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments
 * This file only reads the chain and encodes calls. The agent's key is used in
 * swap.ts. It imports nothing from the app, so scripts/uniswap-check.mjs can
 * load it with plain Node.
 */
import {
  createPublicClient, encodeFunctionData, fallback, http, parseAbi, parseEther, parseEventLogs, zeroAddress, type Address, type Hex,
} from "viem";
import { baseSepolia } from "viem/chains";

export const labChain = baseSepolia;
export const labClient = createPublicClient({
  chain: labChain,
  transport: fallback([
    http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 3500, retryCount: 0 }),
    http("https://base-sepolia-rpc.publicnode.com", { timeout: 3500, retryCount: 0 }),
  ], { retryCount: 0 }),
});

export const UNISWAP = {
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  quoterV2: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
  swapRouter02: "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4",
  weth: "0x4200000000000000000000000000000000000006",
} as const;
/** Circle USDC on Base Sepolia, the token the services' x402 payments settle in. */
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const FEE_TIERS = [100, 500, 3000, 10000] as const;

export const ANALYSIS_PRICE = BigInt(500_000); // 0.50 test USDC, six decimals
/**
 * The most ETH one funding swap may take (quote plus slippage), before gas: AGENT_MAX_SWAP_ETH,
 * default 0.001 test ETH. That buys about 3 test USDC on the Base Sepolia pool, above the largest
 * price an agent pays per run (2.00 USDC).
 */
export const MAX_FUNDING_WEI = parseEther(
  /^\d{1,3}(\.\d{1,18})?$/.test((process.env.AGENT_MAX_SWAP_ETH || "").trim()) ? process.env.AGENT_MAX_SWAP_ETH!.trim() : "0.001",
);
/** Room above the quote for price movement. Unused ETH is refunded in the same transaction. */
export const SLIPPAGE_BPS = BigInt(100); // 1%

const factoryAbi = parseAbi(["function getPool(address,address,uint24) view returns (address)"]);
const quoterAbi = parseAbi([
  "function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountIn,uint160,uint32,uint256)",
]);
export const routerAbi = parseAbi([
  "function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
  "function refundETH() payable",
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)",
]);
export const poolAbi = parseAbi([
  "event Swap(address indexed sender,address indexed recipient,int256 amount0,int256 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
]);
export const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface ExactOutputQuote {
  pool: Address;
  fee: number;
  amountIn: bigint;
  block: bigint;
}

/** The cheapest WETH → tokenOut exact-output quote over the v3 fee tiers, all read at one block. */
export async function bestExactOutputQuote(tokenOut: Address, amountOut: bigint): Promise<ExactOutputQuote> {
  const blockNumber = await labClient.getBlockNumber({ cacheTime: 0 });
  const quotes = await Promise.allSettled(FEE_TIERS.map(async (fee) => {
    const pool = await labClient.readContract({
      address: UNISWAP.factory, abi: factoryAbi, functionName: "getPool", args: [UNISWAP.weth, tokenOut, fee], blockNumber,
    });
    if (pool === zeroAddress) return null;
    const { result: [amountIn] } = await labClient.simulateContract({
      address: UNISWAP.quoterV2, abi: quoterAbi, functionName: "quoteExactOutputSingle", blockNumber,
      args: [{ tokenIn: UNISWAP.weth, tokenOut, amount: amountOut, fee, sqrtPriceLimitX96: BigInt(0) }],
    });
    return amountIn > BigInt(0) ? { pool, fee, amountIn, block: blockNumber } : null;
  }));
  const best = quotes.flatMap((quote) => quote.status === "fulfilled" && quote.value ? [quote.value] : [])
    .sort((a, b) => a.amountIn < b.amountIn ? -1 : a.amountIn > b.amountIn ? 1 : 0)[0];
  if (!best) throw new Error("No pool returned a usable testnet quote.");
  return best;
}

/** The Uniswap Trading API (https://developers.uniswap.org). Optional: used only when UNISWAP_API_KEY is set. */
export const TRADING_API = "https://trade-api.gateway.uniswap.org/v1";
const NATIVE_ETH = "0x0000000000000000000000000000000000000000";

export interface TradingApiQuote {
  requestId: string;
  routing: string;
  /** Wei of ETH the API's best route takes for the exact output. */
  amountIn: string;
  amountOut: string;
  routeString: string | null;
  blockNumber: string | null;
  gasFeeUSD: string | null;
}

/**
 * A second, independent price for the same purchase: the Trading API's exact-output quote,
 * native ETH in, routed over v2/v3/v4 (no UniswapX, so no smart wallet is needed). Read-only.
 * Returns null when no API key is set; throws when the API refuses or answers badly.
 */
export async function tradingApiQuote(
  tokenOut: Address,
  amountOut: bigint,
  swapper: Address,
  apiKey: string | undefined = process.env.UNISWAP_API_KEY,
): Promise<TradingApiQuote | null> {
  const key = (apiKey ?? "").trim();
  if (!key) return null;
  const response = await fetch(`${TRADING_API}/quote`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": key,
      "x-agent-info": JSON.stringify({ decision_origin: "autonomous", integration_name: "invoka-buyer-agent" }),
    },
    body: JSON.stringify({
      type: "EXACT_OUTPUT",
      amount: amountOut.toString(),
      tokenInChainId: labChain.id,
      tokenOutChainId: labChain.id,
      tokenIn: NATIVE_ETH,
      tokenOut,
      swapper,
      routingPreference: "BEST_PRICE",
      protocols: ["V2", "V3", "V4"],
    }),
    signal: AbortSignal.timeout(6000),
    cache: "no-store",
  });
  const body = await response.json().catch(() => null) as {
    requestId?: string; routing?: string; errorCode?: string; detail?: string;
    quote?: { input?: { amount?: string }; output?: { amount?: string }; routeString?: string; blockNumber?: string; gasFeeUSD?: string };
  } | null;
  if (!response.ok) {
    throw new Error(`Trading API HTTP ${response.status}${body?.errorCode ? ` ${body.errorCode}` : ""}${body?.detail ? `: ${String(body.detail).slice(0, 160)}` : ""}`);
  }
  const amountIn = body?.quote?.input?.amount;
  const out = body?.quote?.output?.amount;
  if (!amountIn || !/^[0-9]+$/.test(amountIn) || !out || !/^[0-9]+$/.test(out)) {
    throw new Error(`Trading API returned no usable ${body?.routing ?? ""} quote.`.replace("  ", " "));
  }
  return {
    requestId: body?.requestId ?? "",
    routing: body?.routing ?? "CLASSIC",
    amountIn,
    amountOut: out,
    routeString: body?.quote?.routeString ?? null,
    blockNumber: body?.quote?.blockNumber ?? null,
    gasFeeUSD: body?.quote?.gasFeeUSD ?? null,
  };
}

/** Read-only quote for the fixed 0.50 USDC sample job (the /transparency page and /api/sponsors). */
export async function quoteAnalysis() {
  const best = await bestExactOutputQuote(USDC, ANALYSIS_PRICE);
  return {
    chainId: labChain.id, block: best.block.toString(), pool: best.pool, fee: best.fee, quoter: UNISWAP.quoterV2,
    wethWei: best.amountIn.toString(), testUsdcUnits: ANALYSIS_PRICE.toString(),
    capWei: MAX_FUNDING_WEI.toString(), withinBudget: maxEthIn(best.amountIn) <= MAX_FUNDING_WEI,
  };
}

/**
 * Check a recorded funding swap on chain (UNISWAP_SWAP_TX, shown on /transparency): a successful
 * SwapRouter02 transaction whose Swap event comes from the official v3 pool for WETH and the
 * token it bought. Returns null when the hash is missing or does not check out.
 */
export async function verifySwap(hash: string | undefined) {
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return null;
  try {
    const [tx, receipt] = await Promise.all([
      labClient.getTransaction({ hash: hash as Hex }),
      labClient.getTransactionReceipt({ hash: hash as Hex }),
    ]);
    if (receipt.status !== "success" || tx.to?.toLowerCase() !== UNISWAP.swapRouter02.toLowerCase()) return null;
    const swap = parseEventLogs({ abi: poolAbi, logs: receipt.logs, eventName: "Swap" })[0];
    if (!swap) return null;
    const read = (functionName: "token0" | "token1" | "fee") =>
      labClient.readContract({ address: swap.address, abi: poolAbi, functionName, blockNumber: receipt.blockNumber });
    const [token0, token1, fee] = await Promise.all([read("token0"), read("token1"), read("fee")]) as [Address, Address, number];
    const official = await labClient.readContract({
      address: UNISWAP.factory, abi: factoryAbi, functionName: "getPool", args: [token0, token1, fee], blockNumber: receipt.blockNumber,
    });
    const wethFirst = token0.toLowerCase() === UNISWAP.weth.toLowerCase();
    if (official.toLowerCase() !== swap.address.toLowerCase() || (!wethFirst && token1.toLowerCase() !== UNISWAP.weth.toLowerCase())) {
      return null;
    }
    const [ethIn, tokenOut] = wethFirst ? [swap.args.amount0, -swap.args.amount1] : [swap.args.amount1, -swap.args.amount0];
    if (ethIn <= BigInt(0) || tokenOut <= BigInt(0)) return null;
    return {
      hash, from: tx.from, block: receipt.blockNumber.toString(), pool: swap.address, fee,
      token: wethFirst ? token1 : token0, ethInWei: ethIn.toString(), tokenOutUnits: tokenOut.toString(),
    };
  } catch {
    return null;
  }
}

// ---- Funding rules. Pure, so scripts/uniswap-check.mjs can test them. ----

/**
 * AGENT_FUNDING: "auto" (default) swaps only when the agent is short of the token,
 * "swap" buys the full price before every payment (a repeatable demo), "off" never swaps.
 */
export type FundingMode = "auto" | "swap" | "off";

export function fundingMode(value: string | undefined): FundingMode {
  const mode = (value ?? "").trim().toLowerCase();
  return mode === "swap" || mode === "off" ? mode : "auto";
}

/** How much of the token to buy before paying `amount`, given the agent's `balance`. Zero means no swap. */
export function amountToBuy(mode: FundingMode, balance: bigint, amount: bigint): bigint {
  if (mode === "off" || amount <= BigInt(0)) return BigInt(0);
  if (mode === "swap") return amount;
  return balance >= amount ? BigInt(0) : amount - balance;
}

/** The most ETH the swap may take: the quote plus slippage, rounded up. */
export function maxEthIn(quotedIn: bigint, slippageBps: bigint = SLIPPAGE_BPS): bigint {
  return quotedIn + (quotedIn * slippageBps + BigInt(9_999)) / BigInt(10_000);
}

/**
 * One SwapRouter02 transaction: an exact-output swap paid in ETH (the router wraps
 * it), then refundETH returns whatever the swap did not use.
 */
export function fundingSwapCall(p: {
  tokenOut: Address;
  amountOut: bigint;
  fee: number;
  recipient: Address;
  maxIn: bigint;
  deadline: bigint;
}): { address: Address; args: readonly [bigint, readonly Hex[]]; value: bigint } {
  const swap = encodeFunctionData({
    abi: routerAbi,
    functionName: "exactOutputSingle",
    args: [{
      tokenIn: UNISWAP.weth,
      tokenOut: p.tokenOut,
      fee: p.fee,
      recipient: p.recipient,
      amountOut: p.amountOut,
      amountInMaximum: p.maxIn,
      sqrtPriceLimitX96: BigInt(0),
    }],
  });
  const refund = encodeFunctionData({ abi: routerAbi, functionName: "refundETH" });
  return { address: UNISWAP.swapRouter02, args: [p.deadline, [swap, refund]], value: p.maxIn };
}
