import { NextRequest, NextResponse } from "next/server";
import { AgentError, agentEnabled, runAgent, type AgentContext, type ChatMessage } from "@/lib/agent";
import { demoOnly } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Chat with the Invoka agent. Signed-in users only (each message costs an AI call). */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (demoOnly && (!agentEnabled || !process.env.SESSION_SECRET)) {
    return NextResponse.json({ error: "Hosted chat is waiting for an AI provider configuration." }, { status: 503 });
  }
  const address = getSessionAddress(request);
  if (!address) {
    return NextResponse.json({ error: "Sign in with your wallet to talk to the agent." }, { status: 401 });
  }
  let body: { messages?: ChatMessage[]; context?: Partial<AgentContext> };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }
  const messages = (body.messages ?? []).filter(
    (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim(),
  );
  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return NextResponse.json({ error: "Send a message first." }, { status: 400 });
  }
  const ctx = body.context ?? {};
  const reportId = typeof ctx.reportId === "string" && /^[0-9a-f]{16}$/.test(ctx.reportId) ? ctx.reportId : null;
  const context: AgentContext = {
    files: Array.isArray(ctx.files)
      ? ctx.files.slice(0, 20).map((f) => ({ name: String(f.name).slice(0, 200), size: Number(f.size) || 0 }))
      : [],
    selected: typeof ctx.selected === "string" ? ctx.selected.slice(0, 200) : null,
    reportId,
    signedIn: true,
  };
  try {
    return NextResponse.json(await runAgent(messages, context));
  } catch (err) {
    const status = err instanceof AgentError ? err.status : 500;
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status });
  }
}
