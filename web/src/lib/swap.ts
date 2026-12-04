/**
 * The buyer agent's Uniswap funding step. Server-only: it signs with
 * AGENT_PRIVATE_KEY, like the x402 client in x402.ts.
 *
 * Before the agent signs an x402 payment, it checks that it holds the token and
 * amount the service asks for. Both were already checked against the service's
 * ENS records (choosePayment in x402.ts). If the agent is short, it buys exactly
 * the missing amount with ETH on Uniswap v3, in one transaction:
 *
 *   best exact-output quote (QuoterV2) → cap check → simulate →
 *   SwapRouter02.multicall(deadline, [exactOutputSingle, refundETH])
 *
 * If any step fails, fundPayment throws a FundingError and the agent pays nothing.
 * AGENT_FUNDING picks the mode: auto (default), swap or off (see sponsor-chain.ts).
 */
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import {
  amountToBuy,
  bestExactOutputQuote,
  erc20Abi,
  fundingMode,
  fundingSwapCall,
  maxEthIn,
  MAX_FUNDING_WEI,
  poolAbi,
  routerAbi,
  type ExactOutputQuote,
  type FundingMode,
} from "@/lib/sponsor-chain";

/** The x402 network the funding swap runs on (Base Sepolia). */
export const FUNDING_NETWORK = "eip155:84532";
const DEADLINE_SECONDS = 600;
const RECEIPT_TIMEOUT_MS = 90_000;

export class FundingError extends Error {}

/** A funding swap that went through, as shown in the run's steps and payment card. */
export interface Funding {
  mode: FundingMode;
  tx: Hex;
  link: string;
  block: string;
  pool: Address;
  fee: number;
  tokenOut: Address;
  /** Token base units bought (exact output). */
  amountOut: string;
  /** Wei the swap took. */
  amountIn: string;
  /** Wei QuoterV2 quoted before the swap. */
  quotedIn: string;
  /** Wei sent with the swap (quote plus slippage); the rest was refunded. */
  maxIn: string;
}

let account: PrivateKeyAccount | null | undefined;
function agentAccount(): PrivateKeyAccount | null {
  if (account === undefined) {
    const raw = (process.env.AGENT_PRIVATE_KEY || "").trim();
    account = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
  }
  return account;
}

const transport = http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 15_000 });
const client = createPublicClient({ chain: baseSepolia, transport });

const reason = (err: unknown) =>
  ((err as { shortMessage?: string })?.shortMessage ?? (err instanceof Error ? err.message : String(err))).slice(0, 240);

// One swap at a time per server instance, so two runs never race for the agent's nonce.
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Make sure the agent holds `option.amount` of `option.asset` before it signs the
 * payment. Returns the swap, or null when no swap was needed (or funding is off).
 */
export async function fundPayment(
  option: { network: string; asset: string; amount: string },
  token: { symbol?: string; decimals?: number } = {},
): Promise<Funding | null> {
  const mode = fundingMode(process.env.AGENT_FUNDING);
  if (mode === "off") return null;
  if (option.network !== FUNDING_NETWORK) {
    if (mode === "swap") throw new FundingError(`Uniswap funding runs on Base Sepolia only; this service is paid on ${option.network}.`);
    return null;
  }
  const agent = agentAccount();
  if (!agent) throw new FundingError("The buyer agent has no key, so it cannot buy tokens on Uniswap.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(option.asset) || !/^[0-9]{1,30}$/.test(option.amount)) {
    throw new FundingError("The payment request has an invalid token or amount.");
  }
  return oneAtATime(() => swapIfShort(agent, mode, option.asset as Address, BigInt(option.amount), token));
}

async function swapIfShort(
  agent: PrivateKeyAccount,
  mode: FundingMode,
  tokenOut: Address,
  amount: bigint,
  token: { symbol?: string; decimals?: number },
): Promise<Funding | null> {
  // "swap" always buys the full price, so only "auto" needs the balance. If it cannot be
  // read, pay as before: the facilitator checks the funds and nothing is charged if short.
  let balance = BigInt(0);
  if (mode === "auto") {
    try {
      balance = await client.readContract({ address: tokenOut, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
    } catch {
      return null;
    }
  }
  const buy = amountToBuy(mode, balance, amount);
  if (buy === BigInt(0)) return null;
  const label = `${formatUnits(buy, token.decimals ?? 6)} ${token.symbol ?? "USDC"}`;

  let quote: ExactOutputQuote;
  try {
    quote = await bestExactOutputQuote(tokenOut, buy);
  } catch (err) {
    throw new FundingError(`Uniswap has no usable quote for ${label} on Base Sepolia right now (${reason(err)}). Nothing was paid.`);
  }
  const maxIn = maxEthIn(quote.amountIn);
  if (maxIn > MAX_FUNDING_WEI) {
    throw new FundingError(
      `Uniswap wants up to ${formatEther(maxIn)} ETH for ${label}, above the agent's swap cap of ${formatEther(MAX_FUNDING_WEI)} ETH. Nothing was paid.`,
    );
  }
  const eth = await client.getBalance({ address: agent.address });
  if (eth <= maxIn) {
    throw new FundingError(
      `To buy ${label} on Uniswap the agent needs about ${formatEther(maxIn)} ETH plus gas on Base Sepolia, but it holds ${formatEther(eth)} ETH. Nothing was paid.`,
    );
  }

  // Simulate right before sending: the same call, from the agent, at the latest block.
  const call = fundingSwapCall({
    tokenOut,
    amountOut: buy,
    fee: quote.fee,
    recipient: agent.address,
    maxIn,
    deadline: BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS),
  });
  let request;
  try {
    ({ request } = await client.simulateContract({
      account: agent, address: call.address, abi: routerAbi, functionName: "multicall", args: call.args, value: call.value,
    }));
  } catch (err) {
    throw new FundingError(`The Uniswap swap for ${label} failed in simulation (${reason(err)}). Nothing was paid.`);
  }

  let hash: Hex;
  try {
    hash = await createWalletClient({ account: agent, chain: baseSepolia, transport }).writeContract(request);
  } catch (err) {
    throw new FundingError(`Could not send the Uniswap swap for ${label} (${reason(err)}). Nothing was paid.`);
  }
  const link = `https://sepolia.basescan.org/tx/${hash}`;
  let receipt;
  try {
    receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  } catch {
    throw new FundingError(`The Uniswap swap ${hash} was sent but not confirmed in time (${link}). Nothing was paid.`);
  }
  if (receipt.status !== "success") throw new FundingError(`The Uniswap swap ${hash} reverted (${link}). Nothing was paid.`);

  // What the swap really took, from the pool's Swap event (the positive side is the ETH paid in).
  const swap = parseEventLogs({ abi: poolAbi, logs: receipt.logs, eventName: "Swap" })
    .find((log) => log.address.toLowerCase() === quote.pool.toLowerCase());
  const spent = swap ? (swap.args.amount0 > BigInt(0) ? swap.args.amount0 : swap.args.amount1) : quote.amountIn;
  return {
    mode,
    tx: hash,
    link,
    block: receipt.blockNumber.toString(),
    pool: quote.pool,
    fee: quote.fee,
    tokenOut,
    amountOut: buy.toString(),
    amountIn: spent.toString(),
    quotedIn: quote.amountIn.toString(),
    maxIn: maxIn.toString(),
  };
}
