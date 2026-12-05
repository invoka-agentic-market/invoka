/**
 * A2A client: find a service's Agent Card through its ENS name (agent-endpoint[a2a]),
 * then get a quote or run it over A2A 1.0 JSON-RPC, paying with x402 when the task asks
 * (A2A x402 extension, standalone flow). Payments are checked against ENS first.
 */
import { randomUUID } from "node:crypto";
import { checkService, describeService, endpoint, readText, refusal } from "./discovery.js";
import type { TrustCheck } from "./trust.js";
import { agentAddress, decode, signPayment, type PaymentRequired } from "./x402.js";

export const X402_EXTENSION = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";

interface AgentCard {
  name: string;
  supportedInterfaces?: { url: string; protocolBinding: string; protocolVersion: string }[];
  skills?: { id: string; name: string }[];
}

interface Part {
  text?: string;
  data?: Record<string, unknown>;
  url?: string;
  mediaType?: string;
}

interface A2AMessage {
  messageId: string;
  role: string;
  parts: Part[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: string; message?: A2AMessage; timestamp?: string };
  artifacts?: { artifactId: string; name?: string; parts: Part[] }[];
}

export type SendResult = { task?: A2ATask; message?: A2AMessage };

export async function fetchCard(url: string): Promise<AgentCard> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as AgentCard;
}

/** The A2A 1.0 JSON-RPC URL a card offers. */
export function jsonRpcUrl(card: AgentCard): string {
  const iface = card.supportedInterfaces?.find((i) => i.protocolBinding === "JSONRPC" && i.protocolVersion === "1.0");
  if (!iface) throw new Error(`${card.name}'s agent card offers no A2A 1.0 JSON-RPC interface.`);
  return iface.url;
}

async function sendMessage(url: string, message: A2AMessage): Promise<SendResult> {
  const res = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(300_000),
    headers: {
      "content-type": "application/json",
      "A2A-Version": "1.0",
      "A2A-Extensions": X402_EXTENSION,
      "X-A2A-Extensions": X402_EXTENSION,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "SendMessage", params: { message } }),
  });
  const body = (await res.json().catch(() => null)) as { result?: SendResult; error?: { code: number; message: string } } | null;
  if (!body || body.error || !body.result) {
    throw new Error(`A2A call failed: ${body?.error ? `${body.error.code} ${body.error.message}` : `HTTP ${res.status}`}`);
  }
  return body.result;
}

const metadataOf = (task?: A2ATask) => (task?.status.message?.metadata ?? {}) as Record<string, unknown>;

/** The x402 settlement transaction of a completed, paid A2A task, if there is one. */
export function settlementTx(result: SendResult): `0x${string}` | null {
  if (result.task?.status.state !== "TASK_STATE_COMPLETED") return null;
  const receipts = metadataOf(result.task)["x402.payment.receipts"];
  const tx = Array.isArray(receipts) ? (receipts[0] as { transaction?: unknown } | undefined)?.transaction : undefined;
  return typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) ? (tx as `0x${string}`) : null;
}

/** Ask a service for its price over A2A. */
export async function a2aQuote(cardUrl: string): Promise<{ card: AgentCard; result: SendResult }> {
  const card = await fetchCard(cardUrl);
  const result = await sendMessage(jsonRpcUrl(card), {
    messageId: randomUUID(),
    role: "ROLE_USER",
    parts: [{ text: "What does a run cost?" }],
  });
  return { card, result };
}

/**
 * Call a service over A2A: `sample` runs the bundled sample (gcms-profile, free), file URLs
 * start a run, anything else asks for the price. `cardUrl` overrides the ENS record (local testing).
 */
export async function a2aCall(
  name: string,
  args: string[],
  cardUrl?: string,
): Promise<SendResult & { card: string; skills?: string[]; note?: string; refused?: boolean; checks?: TrustCheck[] }> {
  const card = cardUrl ?? endpoint(await readText(name, "agent-endpoint[a2a]"));
  if (!card) throw new Error(`${name} has no agent-endpoint[a2a] record yet.`);
  const agentCard = await fetchCard(card);
  const url = jsonRpcUrl(agentCard);
  const fileUrls = args.filter((a) => /^https?:\/\//.test(a));
  const text = args.filter((a) => !/^https?:\/\//.test(a)).join(" ");
  const parts: Part[] = fileUrls.length
    ? [{ data: { file_urls: fileUrls, ...(text ? { goal: text } : {}) }, mediaType: "application/json" }]
    : [{ text: text || "What does a run cost?" }];

  let result = await sendMessage(url, { messageId: randomUUID(), role: "ROLE_USER", parts });
  let checks: TrustCheck[] | undefined;
  const task = result.task;
  const meta = metadataOf(task);
  if (task?.status.state === "TASK_STATE_INPUT_REQUIRED" && meta["x402.payment.status"] === "payment-required") {
    const required = meta["x402.payment.required"] as PaymentRequired;
    // The same four checks as every other paying path (trust.ts); a refusal signs nothing.
    const trust = await checkService(await describeService(name), required ?? null);
    if (!trust.ok || !trust.option) return { card, ...result, ...refusal(trust) };
    if (!agentAddress) return { card, ...result, checks: trust.checks, note: "Set AGENT_PRIVATE_KEY to let this agent pay." };
    const payload = decode<Record<string, unknown>>(await signPayment(required, trust.option));
    checks = trust.checks;
    result = await sendMessage(url, {
      messageId: randomUUID(),
      role: "ROLE_USER",
      taskId: task.id,
      contextId: task.contextId,
      parts: [{ text: "Payment authorization attached." }],
      metadata: { "x402.payment.status": "payment-submitted", "x402.payment.payload": payload },
    });
  }
  return { card, skills: agentCard.skills?.map((s) => s.id), ...result, ...(checks ? { checks } : {}) };
}
