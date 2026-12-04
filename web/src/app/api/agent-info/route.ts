import { NextResponse } from "next/server";
import { conciergeConfigured, conciergeFetch } from "@/lib/concierge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The buyer agent's public info (name, address, balance, cap), from the agent service. */
export async function GET(): Promise<NextResponse> {
  if (!conciergeConfigured) return NextResponse.json({ enabled: false, reason: "not_configured" });
  try {
    const res = await conciergeFetch("/agent", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return NextResponse.json({ enabled: false, reason: "unavailable" });
    return NextResponse.json(await res.json());
  } catch {
    return NextResponse.json({ enabled: false, reason: "unavailable" });
  }
}
