import { NextRequest, NextResponse } from "next/server";
import { ApprovalError, prepareDecision } from "@/lib/approvals";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Owner only. Body: { id, decision: "approve" | "cancel" }. Returns the EIP-712 typed data the owner's
 * wallet signs (a Bloxchain meta-transaction for that request) and the parameters to send back to /relay.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; decision?: unknown };
  try {
    return NextResponse.json(await prepareDecision(getSessionAddress(req), body));
  } catch (error) {
    if (error instanceof ApprovalError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Could not prepare the request right now. Try again." }, { status: 502 });
  }
}
