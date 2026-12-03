import { NextResponse } from "next/server";
import { listServices } from "@/lib/ens";
import { agentEnabled } from "@/lib/agent";
import { privateAnalysesAvailable } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const directory = await listServices();
    const hostedSignIn = Boolean(process.env.SESSION_SECRET);
    return NextResponse.json({
      ...directory,
      privateAnalysesAvailable,
      chatAvailable: agentEnabled && (!directory.demoOnly || hostedSignIn),
      aiReportsAvailable: agentEnabled && (!directory.demoOnly ||
        (hostedSignIn && Boolean(process.env.INVOKA_INTERNAL_API_SECRET))),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not list services." },
      { status: 502 },
    );
  }
}
