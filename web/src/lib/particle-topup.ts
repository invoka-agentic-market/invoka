/**
 * The buyer agent asks the lab's governed account for ETH (Bloxchain, Base Sepolia). Server-only: it
 * signs with AGENT_PRIVATE_KEY, like swap.ts and x402.ts.
 *
 * The agent needs ETH for gas and for the Uniswap funding swap. Nobody tops it up freely: when it runs
 * low, it files a request on the lab's BasicAccount (BLOXCHAIN_DEMO_ACCOUNT) with
 * executeWithTimeLock(native transfer of TOPUP_WEI to itself). Its INVOKA_BUYER_AGENT role may only
 * request, so the ETH moves only when the lab manager approves: after the account's timelock, or at once
 * with the manager's signature (scripts/particle-demo.mjs approve --id N --meta --send).
 *
 * Off unless AGENT_TOPUP=bloxchain. It runs after the payment step, keeps at most one open request,
 * and never throws: a failure here never fails or blocks a paid run.
 */
import { GUARD_CONTROLLER_OPERATION_TYPES, txIdFromReceipt, txStatusName } from "@bloxchain/sdk";
import { createPublicClient, createWalletClient, formatEther, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { accountAbi, NATIVE_TRANSFER_SELECTOR, payoutAbi, TOPUP_WEI, topUpConfig } from "@/lib/particle";

/** Gas the approved native transfer forwards to the agent (same as scripts/particle-demo.mjs). */
const INNER_GAS_LIMIT = BigInt(100_000);
const RECEIPT_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 45_000;
const explorer = "https://sepolia.basescan.org";

export interface TopUp {
  /** requested: a new request was filed now; waiting: one is already open; no-budget: the account is short. */
  status: "requested" | "waiting" | "no-budget";
  account: Address;
  agentBalanceWei: string;
  valueWei: string;
  ledgerId?: string;
  releaseTime?: number;
  hash?: Hex;
  link?: string;
}

let signer: PrivateKeyAccount | null | undefined;
function agentAccount(): PrivateKeyAccount | null {
  if (signer === undefined) {
    const raw = (process.env.AGENT_PRIVATE_KEY || "").trim();
    try {
      signer = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
    } catch {
      signer = null;
    }
  }
  return signer;
}

const transport = http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 10_000 });
const client = createPublicClient({ chain: baseSepolia, transport });

// One request at a time per server instance, so two runs finishing together file at most one.
let inflight: Promise<TopUp | null> | null = null;

/**
 * If the agent holds less ETH than the threshold, ask the governed account for a top-up (or report the
 * request that is already open). Returns null when it is off, not needed, or anything fails.
 * Only the house agent holds the buyer role on the lab's account: a user's own agent (`payer.kind`
 * "user") is funded by its owner, so it never asks.
 */
export function requestTopUpIfLow(payer?: { kind: "house" | "user" }): Promise<TopUp | null> {
  if (payer && payer.kind !== "house") return Promise.resolve(null);
  const config = topUpConfig();
  const agent = agentAccount();
  if (!config.enabled || !config.account || !agent) return Promise.resolve(null);
  if (!inflight) {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), TOTAL_TIMEOUT_MS));
    inflight = Promise.race([fileRequest(config.account, agent, config.belowWei).catch(() => null), timeout])
      .finally(() => { inflight = null; });
  }
  return inflight;
}

async function fileRequest(account: Address, agent: PrivateKeyAccount, belowWei: bigint): Promise<TopUp | null> {
  const balance = await client.getBalance({ address: agent.address });
  if (balance >= belowWei) return null;
  const base = { account, agentBalanceWei: balance.toString(), valueWei: TOPUP_WEI.toString() };

  // At most one open request: the agent's role may read the account's pending ledger entries.
  const pending = await client.readContract({ address: account, abi: accountAbi, functionName: "getPendingTransactions", account: agent.address });
  for (const id of pending) {
    const record = await client.readContract({ address: account, abi: accountAbi, functionName: "getTransaction", args: [id], account: agent.address });
    if (getAddress(record.params.requester) === agent.address && txStatusName(record.status) === "PENDING"
      && record.params.executionSelector.toLowerCase() === NATIVE_TRANSFER_SELECTOR) {
      return { ...base, status: "waiting", ledgerId: id.toString(), releaseTime: Number(record.releaseTime) };
    }
  }
  if ((await client.getBalance({ address: account })) < TOPUP_WEI) return { ...base, status: "no-budget" };

  // Simulate as the agent, then send the same call: a request, never an approval.
  const { request } = await client.simulateContract({
    account: agent, address: account, abi: payoutAbi, functionName: "executeWithTimeLock",
    args: [agent.address, TOPUP_WEI, NATIVE_TRANSFER_SELECTOR, "0x", INNER_GAS_LIMIT, GUARD_CONTROLLER_OPERATION_TYPES.NATIVE_TRANSFER],
  });
  const hash = await createWalletClient({ account: agent, chain: baseSepolia, transport }).writeContract(request);
  const link = `${explorer}/tx/${hash}`;
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS }).catch(() => null);
  if (!receipt) return { ...base, status: "requested", hash, link };
  if (receipt.status !== "success") return null;
  const ledgerId = txIdFromReceipt(receipt, { address: account });
  let releaseTime: number | undefined;
  if (ledgerId !== undefined) {
    const record = await client.readContract({ address: account, abi: accountAbi, functionName: "getTransaction", args: [ledgerId], account: agent.address }).catch(() => null);
    releaseTime = record ? Number(record.releaseTime) : undefined;
  }
  return { ...base, status: "requested", ledgerId: ledgerId?.toString(), releaseTime, hash, link };
}

const utc = (sec?: number) => (sec ? `${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` : "the timelock");

/** The run step that shows the top-up in the app. */
export function topUpStep(t: TopUp, agentName: string): { title: string; detail: string; link?: string } {
  const amount = `${formatEther(BigInt(t.valueWei))} ETH`;
  const left = Number(formatEther(BigInt(t.agentBalanceWei))).toFixed(6);
  const low = `${agentName} has ${left} ETH left for gas and swaps`;
  if (t.status === "no-budget") {
    return { title: "Lab budget is empty (Bloxchain)", detail: `${low}, but the lab's governed account holds less than ${amount}. No request was filed.` };
  }
  const id = t.ledgerId ? `#${t.ledgerId}` : "";
  if (t.status === "waiting") {
    return {
      title: "Top-up request still waiting (Bloxchain)",
      detail: `${low}. Its request ${id} for ${amount} waits for the lab manager (direct approval from ${utc(t.releaseTime)}, or now with the manager's signature). The agent's role cannot approve it.`,
      link: `${explorer}/address/${t.account}`,
    };
  }
  return {
    title: "Asked the lab's governed account for ETH (Bloxchain)",
    detail: `${low}, so it requested ${amount} from the lab's account (request ${id}). Nothing moves until the lab manager approves: directly from ${utc(t.releaseTime)}, or now by signature. The agent's role can only request.`,
    link: t.link,
  };
}
