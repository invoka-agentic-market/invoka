import { NextResponse, type NextRequest } from "next/server";
import { normalize } from "viem/ens";
import { getAgentFor, houseAgent, userAgentsReady, type BuyerAgent } from "@/lib/buyer";
import { ensClient } from "@/lib/ens";
import { topUpConfig } from "@/lib/particle";
import { getSessionAddress } from "@/lib/session";
import { fundingMode, labClient, verifySwap } from "@/lib/sponsor-chain";
import { ensAppUrl } from "@/lib/user-agents/ens";
import { agentBalance } from "@/lib/x402";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAYMENT_TOKEN = (process.env.AGENT_PAYMENT_TOKEN ||
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e") as `0x${string}`;

// A mined swap never changes, so a verified one is read from the chain once per server instance.
let recordedSwap: { hash: string; value: Awaited<ReturnType<typeof verifySwap>> } | null = null;
async function fundingSwap() {
  const hash = (process.env.UNISWAP_SWAP_TX || "").trim();
  if (!hash) return null;
  if (recordedSwap?.hash !== hash) {
    const value = await verifySwap(hash);
    if (!value) return null;
    recordedSwap = { hash, value };
  }
  return recordedSwap.value;
}

/**
 * The buyer agent that pays for this visitor: their own agent (USER_AGENTS=1, once created) or the
 * house agent. Its ENS name, address, balances, spending cap and what each integration will do.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  let agent: BuyerAgent;
  try {
    agent = await getAgentFor(getSessionAddress(request));
  } catch {
    agent = houseAgent();
  }
  const own = agent.kind === "user";
  const common = { kind: agent.kind, userAgents: userAgentsReady() };
  if (!agent.account) return NextResponse.json({ ...common, enabled: false, name: agent.name });
  let ensAddress: string | null = null;
  try {
    ensAddress = (await ensClient.getEnsAddress({ name: normalize(agent.name) })) ?? null;
  } catch {
    ensAddress = null;
  }
  const [balance, swap, ethWei] = await Promise.all([
    agentBalance(PAYMENT_TOKEN, undefined, agent.address),
    own ? null : fundingSwap(),
    agent.address ? labClient.getBalance({ address: agent.address }).catch(() => null) : null,
  ]);
  const topUp = topUpConfig();
  return NextResponse.json({
    ...common,
    enabled: true,
    name: agent.name,
    address: agent.address,
    owner: agent.owner ?? null,
    ensApp: ensAppUrl(agent.name),
    // True when the agent's ENS name points to the key it pays with.
    nameVerified: Boolean(ensAddress && agent.address && ensAddress.toLowerCase() === agent.address.toLowerCase()),
    balance,
    symbol: "USDC",
    network: "Base Sepolia",
    maxPerRun: agent.maxPerRun,
    // AGENT_FUNDING, and the recorded Uniswap funding swap (UNISWAP_SWAP_TX) once it checks out on chain.
    funding: fundingMode(process.env.AGENT_FUNDING),
    fundingSwap: swap && agent.address && swap.from.toLowerCase() === agent.address.toLowerCase()
      ? { hash: swap.hash, ethInWei: swap.ethInWei, tokenOutUnits: swap.tokenOutUnits, block: swap.block }
      : null,
    // Base Sepolia ETH: pays gas and Uniswap swaps.
    ethBalanceWei: ethWei === null ? null : ethWei.toString(),
    // AGENT_ENS_UPDATES=1: the agent writes each settled purchase to its own ENS name.
    ensUpdates: process.env.AGENT_ENS_UPDATES === "1",
    // AGENT_TOPUP=bloxchain: when low on ETH, the house agent asks the lab's governed account (owner approves).
    topUp: own
      ? { enabled: false, belowWei: "0", account: null }
      : { enabled: topUp.enabled, belowWei: topUp.belowWei.toString(), account: topUp.account },
  });
}
