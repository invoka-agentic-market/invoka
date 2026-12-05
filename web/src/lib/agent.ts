/**
 * The Invoka chat agent. It reads the user's request, finds services on ENS,
 * decides which one fits, and tells the UI what to prepare. It never pays: the
 * user's Run click lets the buyer agent pay with x402.
 *
 * Uses any OpenAI-compatible chat API with tool calling (AI_API_URL, AI_API_KEY,
 * AI_MODEL), the same settings as the API's AI reports.
 */
import { demoOnly, listServices, parentName, type ServiceEntry } from "@/lib/ens";
import type { PrivateReport } from "@/lib/private-analyses";
import { apiGet, ownedReport } from "@/lib/run-reports";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AgentContext {
  files: { name: string; size: number }[];
  selected: string | null;
  reportId: string | null;
  signedIn: boolean;
  /** The signed-in wallet: read_results only reads its own runs. */
  wallet?: string;
  privateReport?: PrivateReport;
}

/** What the agent decided; the UI applies it. */
export interface AgentAction {
  type: "choose_service";
  service: string;
  reason: string;
  goal: string;
  noise_threshold_percent: number | null;
  /** Text services (explain-tx): the input the agent read from the request, e.g. {tx_hash, chain}. */
  input?: Record<string, string> | null;
}

/** One tool call, shown in the chat so the user sees what the agent did. */
export interface AgentStep {
  tool: string;
  summary: string;
}

export interface AgentReply {
  reply: string;
  action: AgentAction | null;
  steps: AgentStep[];
  model: string;
  mode: AgentMode;
}

export type AgentMode = "standard" | "deep";

export class AgentError extends Error {
  constructor(
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

const providers = {
  standard: {
    url: (process.env.AI_API_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/+$/, ""),
    key: process.env.AI_API_KEY || "",
    model: process.env.AI_MODEL || "",
    maxTokens: 800,
  },
  deep: {
    url: (process.env.NEBIUS_API_URL || "https://api.tokenfactory.nebius.com/v1").replace(/\/+$/, ""),
    key: process.env.NEBIUS_API_KEY || "",
    model: process.env.NEBIUS_MODEL || "",
    maxTokens: 1500,
  },
};
export const agentEnabled = Boolean(providers.standard.key && providers.standard.model);
export const deepAgentEnabled = Boolean(providers.deep.key && providers.deep.model);

const MAX_TURNS = 6;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS = [2000, 5000, 10000];

const SYSTEM_PROMPT = `You are the Invoka agent. Each service has an ENS name under ${parentName}. The service directory distinguishes published ENS records from draft records.

Your job:
1. Understand what the user wants to learn from their data.
2. Call find_services to read the services from ENS. Never invent a service, price or capability.
3. Pick the single best service and call choose_service with a short reason. Pick it yourself; do not ask the user to choose.
   - One sample, overview of what is in it: the profile service.
   - Wants compound names / identification: the identify service.
   - Two or more samples to compare: the compare service.
   - A dose-response table (dose, number affected, group size), an LD50/LC50/ED50 or a dose-response curve: the ld50-fit service.
   - A blockchain transaction to understand (a 0x… hash of 64 hex characters): the explain-tx service. Pass the hash as tx_hash, and the chain if the user named one.
   Use each service's description and agent-context to confirm.
   If the request needs two services (e.g. identify compounds and estimate an LD50), choose the first one now, and say which service handles the second part and that they can run it next.
4. Explain the choice, required input and price. ${demoOnly
  ? "This deployment runs a free bundled synthetic sample. Invite the user to run the sample. Do not ask for a file or payment."
  : "When they press Run, their buyer agent pays the service with x402 after checking the price, token and chain against the service's ENS records. The user approves each run with that button; you cannot pay for them."}
5. If the request is unclear, ask one short question instead of choosing.
6. You see only file names and sizes, never file contents. Do not claim what a file contains or lacks; if the answer depends on the data (units, endpoint, species, acquisition mode), say what the user should confirm.
7. If a run has finished (a report id is in the context), use read_results to answer questions about it. Use only that data. Library matches are likely identities, not confirmations; area % is relative abundance, not concentration.

Keep replies short: 2 to 5 sentences, plain language, no tables.`;

const PRIVATE_PROMPT = `You help interpret one private GC-MS report selected by its owner.
Call read_results to get the report's calculated peak summary before answering questions about it.
Use only the supplied measurements. Peak area percent is relative and cannot establish concentration.
A peak profile cannot identify a compound on its own. If the report cannot answer a question, say what additional measurement is needed.
Keep replies short and refer to the measured peaks and retention times where relevant.`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "find_services",
      description: `Read the services published as ENS subnames of ${parentName}: name, description, agent context, price, number of files and track record.`,
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "choose_service",
      description: "Select the service that best answers the user's request. The UI selects it and asks the user for the files and the payment.",
      parameters: {
        type: "object",
        properties: {
          ens_name: { type: "string", description: "Full ENS name of the service, from find_services." },
          reason: { type: "string", description: "One sentence: why this service fits the request." },
          goal: { type: "string", description: "The user's question, rewritten clearly. The AI report will answer it." },
          noise_threshold_percent: {
            type: "number",
            description: "Optional. Only if the user asks for more or fewer peaks (default 2.5; lower finds smaller peaks).",
          },
          tx_hash: { type: "string", description: "explain-tx only: the transaction hash from the user's message." },
          chain: {
            type: "string",
            description: "explain-tx only, optional: ethereum, base, sepolia or base-sepolia, if the user named the chain.",
          },
        },
        required: ["ens_name", "reason", "goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_results",
      description: "Read the summary and AI report of the run that just finished, to answer questions about it.",
      parameters: { type: "object", properties: {} },
    },
  },
];

type ApiMessage = Record<string, unknown> & { role: string };
interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function complete(
  provider: (typeof providers)[AgentMode],
  messages: ApiMessage[],
  tools: typeof TOOLS,
): Promise<ApiMessage & { tool_calls?: ToolCall[]; content?: string | null }> {
  let res: Response | null = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      res = await fetch(`${provider.url}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${provider.key}` },
        body: JSON.stringify({ model: provider.model, messages, tools, max_tokens: provider.maxTokens }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (attempt === RETRY_DELAYS.length) {
        throw new AgentError(`Could not reach the AI provider: ${err instanceof Error ? err.message : err}`);
      }
      await sleep(RETRY_DELAYS[attempt]);
      continue;
    }
    if (res.ok || !RETRY_STATUS.has(res.status) || attempt === RETRY_DELAYS.length) break;
    await sleep(RETRY_DELAYS[attempt]);
  }
  if (!res) throw new AgentError("No response from the AI provider.");
  if (RETRY_STATUS.has(res.status)) {
    throw new AgentError(`The AI model is busy or rate-limited right now (HTTP ${res.status}). Try again in a minute.`, 503);
  }
  if (!res.ok) throw new AgentError(`The AI provider returned HTTP ${res.status}.`);
  const data = (await res.json()) as { choices?: { message?: ApiMessage }[] };
  const message = data.choices?.[0]?.message;
  if (!message) throw new AgentError("Unexpected response from the AI provider.");
  return message as ApiMessage & { tool_calls?: ToolCall[]; content?: string | null };
}

const fileRule = (s: ServiceEntry) => {
  const min = s.manifest?.input?.min_files ?? 1;
  const max = s.manifest?.input?.max_files ?? 1;
  return min === max ? `exactly ${min}` : `${min} to ${max}`;
};

function catalog(services: ServiceEntry[]) {
  return services.map((s) => ({
    ens_name: s.name,
    title: s.manifest?.title ?? s.label,
    description: s.records.description,
    agent_context: s.records["agent-context"],
    price: s.price ?? "free",
    inputs: s.manifest?.input?.mode === "demo"
      ? "Bundled synthetic sample"
      : s.manifest?.input?.mode === "text"
        ? `No files. Fields: ${Object.entries(s.manifest.input.fields ?? {}).map(([k, f]) => (f.required === false ? `${k} (optional)` : k)).join(", ")}`
        : `${fileRule(s)} file(s)`,
    published_on_ens: s.onEns,
    pays_to: s.address,
    past_runs: s.trackRecord?.runs ?? 0,
    code_verified: s.codeMatchesEns,
  }));
}

async function readResults(reportId: string, wallet: string): Promise<unknown> {
  const report = await ownedReport(reportId, wallet);
  if (!report) return { error: "Report not found." };
  const aiRes = await apiGet(`/reports/${reportId}/ai-report`);
  const ai = (aiRes.ok ? await aiRes.json() : null) as { markdown?: string } | null;
  return {
    service: report.service,
    question: (report.params as Record<string, unknown> | undefined)?.goal ?? null,
    inputs: (report.inputs as { name: string }[] | undefined)?.map((i) => i.name),
    summary: report.summary,
    ai_report: ai?.markdown ?? "Not written yet.",
  };
}

function contextNote(ctx: AgentContext): string {
  const files = ctx.files.length
    ? ctx.files.map((f) => `${f.name} (${(f.size / 1048576).toFixed(1)} MB)`).join(", ")
    : "none yet";
  return [
    `Context from the app (not from the user):`,
    `- Files the user has added (names and sizes only; you cannot see their contents): ${files}`,
    `- Selected service: ${ctx.selected ?? "none"}`,
    `- Signed in with wallet: ${ctx.signedIn ? "yes" : "no"}`,
    `- Finished run report id: ${ctx.reportId ?? "none"}`,
  ].join("\n");
}

/** Run the agent on the conversation and return its reply and decision. */
export async function runAgent(history: ChatMessage[], ctx: AgentContext, mode: AgentMode = "standard"): Promise<AgentReply> {
  const provider = providers[mode];
  if (!provider.key || !provider.model) throw new AgentError("The selected AI mode is unavailable.", 503);
  const tools = ctx.privateReport ? TOOLS.filter((tool) => tool.function.name === "read_results") : TOOLS;
  const messages: ApiMessage[] = [
    { role: "system", content: ctx.privateReport ? PRIVATE_PROMPT : `${SYSTEM_PROMPT}\n\n${contextNote(ctx)}` },
    ...history.slice(-20).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) })),
  ];
  const steps: AgentStep[] = [];
  let action: AgentAction | null = null;
  let services: ServiceEntry[] | null = null;
  const loadServices = async () => (services ??= (await listServices()).services);

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const message = await complete(provider, messages, tools);
    // Keep the provider's message as-is (some models attach signatures to tool calls).
    messages.push(message);
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      const reply = (message.content ?? "").trim();
      return { reply: reply || (action ? `I chose ${action.service}.` : "The model returned no answer."), action, steps, model: provider.model, mode };
    }

    for (const call of calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}");
      } catch {
        // leave empty; the tool reports what is missing
      }
      let result: unknown;
      switch (tools.some((tool) => tool.function.name === call.function.name) ? call.function.name : "") {
        case "find_services": {
          const list = await loadServices();
          result = { parent: parentName, services: catalog(list) };
          const source = list.some((item) => item.onEns) ? "ENS" : "the draft directory";
          steps.push({ tool: "find_services", summary: `Read ${list.length} services from ${source} under ${parentName}` });
          break;
        }
        case "choose_service": {
          const list = await loadServices();
          const name = String(args.ens_name ?? "").toLowerCase();
          const svc = list.find((s) => s.name === name);
          if (!svc) {
            result = { error: `No service named '${name}'. Use a name from find_services.` };
            break;
          }
          const noise = Number(args.noise_threshold_percent);
          const text = svc.manifest?.input?.mode === "text";
          const txHash = typeof args.tx_hash === "string" ? args.tx_hash.trim().slice(0, 80) : "";
          const chain = typeof args.chain === "string" ? args.chain.trim().slice(0, 40) : "";
          action = {
            type: "choose_service",
            service: svc.name,
            reason: String(args.reason ?? "").slice(0, 500),
            goal: String(args.goal ?? "").slice(0, 2000),
            noise_threshold_percent: Number.isFinite(noise) && noise > 0 && noise <= 100 ? noise : null,
            input: text ? { ...(txHash ? { tx_hash: txHash } : {}), ...(chain ? { chain } : {}) } : null,
          };
          steps.push({ tool: "choose_service", summary: `Chose ${svc.name} (${svc.price ?? "free"})` });
          result = {
            ok: true,
            service: svc.name,
            price: svc.price ?? "free",
            files_needed: svc.manifest?.input?.mode === "demo" || svc.manifest?.input?.mode === "text" ? 0 : fileRule(svc),
            files_added: ctx.files.length,
          };
          break;
        }
        case "read_results": {
          if (ctx.privateReport) {
            const { samples, top_peaks } = ctx.privateReport.summary;
            result = {
              samples: samples.map(({ total_scans, peak_count }) => ({ total_scans, peak_count })),
              top_peaks,
            };
            steps.push({ tool: "read_results", summary: "Read the selected private report’s peak summary" });
            break;
          }
          if (!ctx.reportId || !ctx.wallet) {
            result = { error: "No finished run yet." };
            break;
          }
          result = await readResults(ctx.reportId, ctx.wallet);
          steps.push({ tool: "read_results", summary: `Read the results of run ${ctx.reportId}` });
          break;
        }
        default:
          result = { error: `Unknown tool ${call.function.name}.` };
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return {
    reply: action ? `I chose ${action.service}: ${action.reason}` : "I could not finish that request. Please rephrase it.",
    action,
    steps,
    model: provider.model,
    mode,
  };
}
