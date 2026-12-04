import { getAddress } from "viem";
import { NextResponse, type NextRequest } from "next/server";
import { userAgentAccount, userAgentsEnabled } from "@/lib/buyer";
import { getSessionAddress } from "@/lib/session";
import { loadAgentRecord } from "@/lib/user-agents/store";
import { withdrawAll } from "@/lib/user-agents/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/agents/me/withdraw: send everything the signed-in wallet's agent holds on Base Sepolia
 * (all USDC, then the remaining ETH) back to that wallet. Only ever to the owner's own address.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!userAgentsEnabled()) return NextResponse.json({ error: "Personal agents are not available here." }, { status: 404 });
  const wallet = getSessionAddress(request);
  if (!wallet || !/^0x[0-9a-f]{40}$/.test(wallet)) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  try {
    const record = await loadAgentRecord(wallet);
    if (!record) return NextResponse.json({ error: "You have no agent." }, { status: 404 });
    if (record.owner.toLowerCase() !== wallet) return NextResponse.json({ error: "Not your agent." }, { status: 403 });
    const txs = await withdrawAll(userAgentAccount(record), getAddress(record.owner));
    return NextResponse.json({ to: getAddress(record.owner), txs }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.warn("Withdraw failed:", err instanceof Error ? err.message.split("\n")[0] : err);
    return NextResponse.json({ error: "The withdrawal did not finish. Check your agent's balance and try again." }, { status: 502 });
  }
}
