import { NextResponse, type NextRequest } from "next/server";
import { houseAgent, userAgentsEnabled, userAgentsReady } from "@/lib/buyer";
import { getSessionAddress } from "@/lib/session";
import { MAX_PER_RUN_CHOICES, NAMESPACE } from "@/lib/user-agents/ens";
import { agentView } from "@/lib/user-agents/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/agents/me: the signed-in wallet's own agent (or null), and the house agent it falls back to. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!userAgentsEnabled()) return NextResponse.json({ enabled: false }, { status: 404 });
  const house = houseAgent();
  const wallet = getSessionAddress(request);
  const base = {
    enabled: true,
    available: userAgentsReady(),
    namespace: NAMESPACE,
    choices: MAX_PER_RUN_CHOICES,
    house: { name: house.name, address: house.address },
    signedIn: Boolean(wallet),
  };
  const headers = { "Cache-Control": "private, no-store" };
  if (!wallet) return NextResponse.json({ ...base, agent: null }, { headers });
  try {
    return NextResponse.json({ ...base, agent: await agentView(wallet) }, { headers });
  } catch (err) {
    console.warn("Could not read the user's agent:", err instanceof Error ? err.message.split("\n")[0] : err);
    return NextResponse.json({ ...base, agent: null, error: "Could not read your agent right now." }, { status: 503, headers });
  }
}
