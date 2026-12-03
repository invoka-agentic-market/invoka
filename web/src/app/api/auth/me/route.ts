import { NextRequest, NextResponse } from "next/server";
import { ensClient } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The signed-in wallet and its ENS name, if it has a primary name. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const address = getSessionAddress(req);
  if (!address) return NextResponse.json({ address: null });
  const ensName = await ensClient.getEnsName({ address }).catch(() => null);
  return NextResponse.json({ address, ensName });
}
