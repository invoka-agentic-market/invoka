"use client";

import { useEffect, useRef, useState } from "react";
import { Markdown } from "@/components/Markdown";
import { Card, Pill, Spinner, friendlyError } from "@/components/ui";

export interface AgentAction {
  type: "choose_service";
  service: string;
  reason: string;
  goal: string;
  noise_threshold_percent: number | null;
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
  error?: boolean;
}

const EXAMPLES = [
  "What compounds are in my essential oil sample?",
  "Give me a quick overview of this chromatogram.",
  "Are my two extracts chemically different?",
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
  onAction,
}: {
  signedIn: boolean;
  demoOnly?: boolean;
  files: File[];
  selected: string | null;
  reportId: string | null;
  onAction: (action: AgentAction) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [thinking, setThinking] = useState(false);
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
        { role: "assistant", content: data.reply, steps: data.steps, action: data.action },
      ]);
      if (data.action) onAction(data.action as AgentAction);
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
            Ask the agent <Pill tone="accent">picks the service for you</Pill>
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            {demoOnly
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
              <Spinner /> The agent is reading ENS and thinking…
            </div>
          )}
        </div>
      )}

      {messages.length === 0 && signedIn && (
        <div className="flex flex-wrap gap-2">
          {(demoOnly ? ["What can the synthetic sample tell me?"] : EXAMPLES).map((ex) => (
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
