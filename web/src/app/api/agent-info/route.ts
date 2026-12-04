import { NextResponse } from "next/server";
import { normalize } from "viem/ens";
import { ensClient } from "@/lib/ens";
import { agent, agentBalance } from "@/lib/x402";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAYMENT_TOKEN = (process.env.AGENT_PAYMENT_TOKEN ||
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e") as `0x${string}`;

/** The buyer agent: its ENS name, address, USDC balance and spending cap. */
export async function GET(): Promise<NextResponse> {
  if (!agent.enabled) return NextResponse.json({ enabled: false, name: agent.name });
  let ensAddress: string | null = null;
  try {
    ensAddress = (await ensClient.getEnsAddress({ name: normalize(agent.name) })) ?? null;
  } catch {
    ensAddress = null;
  }
  return NextResponse.json({
    enabled: true,
    name: agent.name,
    address: agent.address,
    // True when the agent's ENS name points to the key it pays with.
    nameVerified: Boolean(ensAddress && agent.address && ensAddress.toLowerCase() === agent.address.toLowerCase()),
    balance: await agentBalance(PAYMENT_TOKEN),
    symbol: "USDC",
    network: "Base Sepolia",
    maxPerRun: agent.maxPerRun,
  });
}
