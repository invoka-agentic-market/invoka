import { NextRequest, NextResponse } from "next/server";
import type { Address } from "viem";
import { listApprovals } from "@/lib/approvals";
import { ensClient } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** ENS primary name of a requester (Sepolia), or null after a short wait. */
const ensName = (address: Address) =>
  Promise.race([
    ensClient.getEnsName({ address }).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
  ]);

/**
 * The governed account's top-up requests, read live from Base Sepolia, and whether the signed-in
 * wallet is the owner. ?summary=1 returns only the pending ids (for the run page).
 */
export async function GET(req: NextRequest) {
  const summary = req.nextUrl.searchParams.get("summary") === "1";
  const data = await listApprovals(getSessionAddress(req), summary ? { summary } : { names: ensName });
  return NextResponse.json(data, { headers: { "cache-control": "no-store" } });
}
