import { NextRequest, NextResponse } from "next/server";
import { AgentError, agentEnabled, deepAgentEnabled, runAgent, type AgentContext, type ChatMessage } from "@/lib/agent";
import { demoOnly } from "@/lib/ens";
import { getPrivateReport, isAnalysisId } from "@/lib/private-analyses";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Chat with the Invoka agent. Signed-in users only (each message costs an AI call). */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (demoOnly && ((!agentEnabled && !deepAgentEnabled) || !process.env.SESSION_SECRET)) {
    return NextResponse.json({ error: "Hosted chat is waiting for an AI provider configuration." }, { status: 503 });
  }
  const address = getSessionAddress(request);
  if (!address) {
    return NextResponse.json({ error: "Sign in with your wallet to talk to the agent." }, { status: 401 });
  }
  let body: { messages?: ChatMessage[]; mode?: unknown; context?: Partial<AgentContext> };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  if (!body || !Array.isArray(body.messages)) {
    return NextResponse.json({ error: "Send a message first." }, { status: 400 });
  }
  const messages = body.messages.slice(-20).filter(
    (m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim(),
  );
  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return NextResponse.json({ error: "Send a message first." }, { status: 400 });
  }
  const ctx = body.context ?? {};
  const reportId = typeof ctx.reportId === "string" ? ctx.reportId : null;
  const mode = body.mode ?? (agentEnabled ? "standard" : "deep");
  if (mode !== "standard" && mode !== "deep") {
    return NextResponse.json({ error: "Choose Standard or Deep reasoning." }, { status: 400 });
  }
  const context: AgentContext = {
    files: Array.isArray(ctx.files)
      ? ctx.files.slice(0, 20).filter(Boolean).map((f) => ({ name: String(f.name).slice(0, 200), size: Number(f.size) || 0 }))
      : [],
    selected: typeof ctx.selected === "string" ? ctx.selected.slice(0, 200) : null,
    reportId: reportId && /^[0-9a-f]{16}$/.test(reportId) ? reportId : null,
    signedIn: true,
    wallet: address,
  };
  try {
    if (reportId && isAnalysisId(reportId)) {
      const ownedReport = await getPrivateReport(address, reportId);
      if (!ownedReport) {
        return NextResponse.json({ error: "Report not found." }, { status: 404 });
      }
      context.privateReport = ownedReport;
    }
    return NextResponse.json(await runAgent(messages, context, mode), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    const status = err instanceof AgentError ? err.status : 500;
    return NextResponse.json({ error: err instanceof AgentError ? err.message : "The agent request could not complete." }, { status });
  }
}
