import { NextResponse } from "next/server";
import { listServices } from "@/lib/ens";
import { agentEnabled, deepAgentEnabled } from "@/lib/agent";
import { privateAnalysesAvailable } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const directory = await listServices();
    const hostedSignIn = Boolean(process.env.SESSION_SECRET);
    const agentAccess = !directory.demoOnly || hostedSignIn;
    return NextResponse.json({
      ...directory,
      privateAnalysesAvailable,
      chatAvailable: (agentEnabled || deepAgentEnabled) && agentAccess,
      standardChatAvailable: agentEnabled && agentAccess,
      deepChatAvailable: deepAgentEnabled && agentAccess,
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
