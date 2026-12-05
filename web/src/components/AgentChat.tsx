"use client";

import { useEffect, useRef, useState } from "react";
import { Markdown } from "@/components/Markdown";
import { Card, Pill, Spinner, friendlyError } from "@/components/ui";
import type { AgentMode } from "@/lib/agent";

export interface AgentAction {
  type: "choose_service";
  service: string;
  reason: string;
  goal: string;
  noise_threshold_percent: number | null;
  /** Text services (explain-tx): e.g. {tx_hash, chain} read from the request. */
  input?: Record<string, string> | null;
}

interface Step {
  tool: string;
  summary: string;
}

interface Message {
  role: "user" | "assistant";
  content: string;
  steps?: Step[];
  action?: AgentAction | null;
  mode?: AgentMode;
  error?: boolean;
}

const EXAMPLES = [
  "What compounds are in my essential oil sample?",
  "Give me a quick overview of this chromatogram.",
  "Are my two extracts chemically different?",
  "What happened in tx 0x4779ae8c84da78d5250a0fd0eaf5c2746dfc42c24bcc5048b9d9032bfd837616?",
];

const STEP_ICON: Record<string, string> = {
  find_services: "⌕",
  choose_service: "✓",
  read_results: "▤",
};

/** Chat with the agent. It reads ENS, picks a service and fills in the order. */
export function AgentChat({
  signedIn,
  demoOnly = false,
  files,
  selected,
  reportId,
  privateReport = false,
  standardAvailable = true,
  deepAvailable = false,
  onAction,
}: {
  signedIn: boolean;
  demoOnly?: boolean;
  files: File[];
  selected: string | null;
  reportId: string | null;
  privateReport?: boolean;
  standardAvailable?: boolean;
  deepAvailable?: boolean;
  onAction?: (action: AgentAction) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
  const [preferDeep, setPreferDeep] = useState(false);
  const mode: AgentMode = deepAvailable && (preferDeep || !standardAvailable) ? "deep" : "standard";
  const listRef = useRef<HTMLDivElement>(null);
  const lastReport = useRef<string | null>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, thinking]);

  // When a run finishes, invite follow-up questions.
  useEffect(() => {
    if (reportId && reportId !== lastReport.current && messages.length > 0) {
      lastReport.current = reportId;
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "Your results are ready. Ask me anything about them." },
      ]);
    }
  }, [reportId, messages.length]);

  const send = async (text: string) => {
    const content = text.trim();
    if (!content || thinking || !signedIn) return;
    const history: Message[] = [...messages, { role: "user", content }];
    setMessages(history);
    setInput("");
    setThinking(true);
    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode,
          messages: history.filter((m) => !m.error).map((m) => ({ role: m.role, content: m.content })),
          context: {
            files: files.map((f) => ({ name: f.name, size: f.size })),
            selected,
            reportId,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Agent failed (${res.status})`);
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: data.reply, steps: data.steps, action: data.action, mode: data.mode },
      ]);
      if (data.action) onAction?.(data.action as AgentAction);
    } catch (err) {
      setMessages((prev) => [...prev, { role: "assistant", content: friendlyError(err), error: true }]);
    } finally {
      setThinking(false);
    }
  };

  return (
    <Card className="p-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            {privateReport ? "Ask about this report" : "Ask the agent"}
            {!privateReport && <Pill tone="accent">Service discovery</Pill>}
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            {privateReport
              ? "When you ask a question, the selected model can read this report’s peak summary."
              : demoOnly
              ? "Ask how to profile the bundled sample or interpret the results."
              : "Say what you want to learn. The agent reads the services from ENS and prepares the order for your approval."}
          </p>
        </div>
        {messages.length > 0 && (
          <button
            type="button"
            onClick={() => setMessages([])}
            className="text-xs text-gray-500 hover:text-gray-200 shrink-0"
          >
            Clear
          </button>
        )}
      </div>
      {deepAvailable && (
        <label className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
          Reasoning mode
          <select
            value={mode} disabled={thinking} onChange={(event) => setPreferDeep(event.target.value === "deep")}
            className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-gray-100"
          >
            {standardAvailable && <option value="standard">Standard</option>}
            <option value="deep">Deep reasoning · Nebius</option>
          </select>
        </label>
      )}

      {messages.length > 0 && (
        <div ref={listRef} className="max-h-96 overflow-y-auto space-y-3 pr-1">
          {messages.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-blue-600 px-3.5 py-2 text-sm text-white whitespace-pre-wrap">
                  {m.content}
                </div>
              </div>
            ) : (
              <div key={i} className="flex gap-2.5">
                <div className="h-7 w-7 shrink-0 rounded-full bg-gradient-to-br from-blue-500 to-emerald-400 text-gray-950 text-xs font-bold flex items-center justify-center">
                  i
                </div>
                <div className="min-w-0 max-w-[85%] space-y-2">
                  {m.mode === "deep" && <div className="text-xs text-gray-400">Nebius · Deep reasoning</div>}
                  {m.steps && m.steps.length > 0 && (
                    <ul className="space-y-1">
                      {m.steps.map((s, j) => (
                        <li key={j} className="text-[11px] text-gray-500 flex items-center gap-1.5">
                          <span className="text-emerald-400">{STEP_ICON[s.tool] ?? "•"}</span> {s.summary}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div
                    className={`rounded-2xl rounded-tl-sm px-3.5 py-2 text-sm ${
                      m.error ? "bg-red-950/50 border border-red-900 text-red-200" : "bg-gray-800/70 text-gray-100"
                    }`}
                  >
                    {m.error ? m.content : <Markdown text={m.content} />}
                  </div>
                  {m.action && (
                    <div className="rounded-xl border border-emerald-800 bg-emerald-950/30 px-3 py-2 text-xs">
                      <div className="text-emerald-300 font-medium">
                        Selected <span className="font-mono">{m.action.service}</span>
                      </div>
                      <div className="text-gray-300 mt-0.5">{m.action.reason}</div>
                      <div className="text-gray-400 mt-1">
                        {demoOnly ? "Run the bundled sample from the summary." : "Add your files below, then run from the summary."}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ),
          )}
          {thinking && (
            <div className="flex gap-2.5 items-center text-xs text-gray-400">
              <Spinner /> {privateReport ? "Interpreting the report…" : "The agent is checking the directory…"}
            </div>
          )}
        </div>
      )}

      {messages.length === 0 && signedIn && (
        <div className="flex flex-wrap gap-2">
          {(privateReport ? ["Which peaks dominate this report?"] : demoOnly ? ["What can the synthetic sample tell me?"] : EXAMPLES).map((ex) => (
            <button
              key={ex}
              type="button"
              onClick={() => void send(ex)}
              className="text-xs px-3 py-1.5 rounded-full border border-gray-700 text-gray-300 hover:border-blue-500 hover:text-white"
            >
              {ex}
            </button>
          ))}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
        className="flex gap-2"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={!signedIn || thinking}
          placeholder={
            !signedIn
              ? "Sign in with your wallet to talk to the agent"
              : reportId
                ? "Ask about your results…"
                : demoOnly ? "Ask about the synthetic sample…" : "e.g. I have a lavender oil run, what's in it?"
          }
          className="flex-1 px-3 py-2.5 text-sm bg-gray-950/60 border border-gray-700 rounded-xl text-white placeholder:text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={!signedIn || thinking || !input.trim()}
          className="px-4 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:bg-gray-800 disabled:text-gray-500 text-white text-sm font-semibold"
        >
          Send
        </button>
      </form>
    </Card>
  );
}
