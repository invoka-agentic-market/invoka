import { NextResponse } from "next/server";
import { apiUrl, blobUploads, listServices } from "@/lib/ens";
import { agentEnabled, deepAgentEnabled } from "@/lib/agent";
import { privateAnalysesAvailable } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Models the API can write AI reports with (standard and, if configured, deep reasoning). */
async function reportModels(): Promise<{ mode: string; model: string }[]> {
  try {
    const res = await fetch(`${apiUrl}/ai/models`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    return res.ok ? ((await res.json()).modes ?? []) : [];
  } catch {
    return [];
  }
}

export async function GET(): Promise<NextResponse> {
  try {
    const [directory, models] = await Promise.all([listServices(), reportModels()]);
    const hostedSignIn = Boolean(process.env.SESSION_SECRET);
    const agentAccess = !directory.demoOnly || hostedSignIn;
    return NextResponse.json({
      ...directory,
      privateAnalysesAvailable,
      reportModels: models,
      blobUploads,
      uploadEnvironment: process.env.VERCEL_ENV === "production" ? "production" : "preview",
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
