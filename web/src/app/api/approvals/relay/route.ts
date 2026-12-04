import { NextRequest, NextResponse } from "next/server";
import { ApprovalError, relayDecision } from "@/lib/approvals";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Owner only. Body: { id, decision, params, signature } from /prepare and the owner's wallet. The server
 * checks the request and the owner's signature, then the broadcaster relays it on Base Sepolia and the
 * route answers with the transaction link and the request's new status.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    return NextResponse.json(await relayDecision(getSessionAddress(req), body));
  } catch (error) {
    if (error instanceof ApprovalError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("approvals relay failed:", error instanceof Error ? error.message.split("\n")[0] : "unknown error");
    return NextResponse.json({ error: "The relay failed. Nothing changed unless a transaction link appears on the page." }, { status: 502 });
  }
}
