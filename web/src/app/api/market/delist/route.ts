import { NextResponse, type NextRequest } from "next/server";
import { withAgentLock } from "@/lib/agent-lock";
import { getSessionAddress } from "@/lib/session";
import { clearCall, delistLabel, marketNameOf, marketRegistrarConfigured, sellerOwner, sellerResolver } from "@/lib/market/ens";
import { labelProblem } from "@/lib/market/listing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/market/delist {label}: the owner of <label>.market.<parent> takes it off the market.
 * The registrar removes the label from market.<parent>'s roster. The name stays the seller's; the
 * answer also carries an optional transaction the seller can sign to clear the price and run URL
 * from the name itself (then no agent can find it as a service, even by name).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const wallet = getSessionAddress(request);
  if (!wallet) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { label?: unknown } | null;
  const label = typeof body?.label === "string" ? body.label.trim().toLowerCase() : "";
  if (labelProblem(label)) return NextResponse.json({ error: "Unknown service." }, { status: 400 });
  const name = marketNameOf(label);
  let resolver;
  try {
    const owner = await sellerOwner(label);
    if (!owner || owner.toLowerCase() !== wallet) return NextResponse.json({ error: `${name} is not yours.` }, { status: 403 });
    resolver = await sellerResolver(label);
  } catch (err) {
    const notSetUp = err instanceof Error && /not set up/.test(err.message);
    return NextResponse.json({ error: notSetUp ? err.message : "Could not read ENS right now." }, { status: 503 });
  }
  if (!marketRegistrarConfigured()) return NextResponse.json({ error: "Delisting is not set up on this server (ENS_REGISTRAR_KEY)." }, { status: 503 });
  return withAgentLock(`market:${label}`, async () => {
    try {
      const txs = await delistLabel(label);
      return NextResponse.json({ name, txs, clear: resolver ? { chainId: 11155111, to: resolver, data: clearCall(name) } : null });
    } catch (err) {
      console.warn("Delisting failed:", err instanceof Error ? err.message.split("\n")[0] : err);
      return NextResponse.json({ error: "Could not delist right now. Try again." }, { status: 502 });
    }
  });
}
