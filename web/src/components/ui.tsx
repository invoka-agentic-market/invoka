import React from "react";

export const short = (hash?: string | null) => (hash ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : "—");

export function Pill({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "good" | "warn" | "bad" | "accent";
  children: React.ReactNode;
}) {
  const tones = {
    neutral: "bg-gray-800/80 text-gray-300 border-gray-700",
    good: "bg-emerald-950/70 text-emerald-300 border-emerald-800",
    warn: "bg-amber-950/70 text-amber-300 border-amber-800",
    bad: "bg-red-950/70 text-red-300 border-red-800",
    accent: "bg-blue-950/70 text-blue-200 border-blue-800",
  };
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border ${tones[tone]}`}>
      {children}
    </span>
  );
}

export function Spinner({ className = "h-3.5 w-3.5" }: { className?: string }) {
  return (
    <span
      className={`inline-block animate-spin rounded-full border-2 border-current border-t-transparent ${className}`}
      aria-hidden
    />
  );
}

export function Card({ className = "", children }: { className?: string; children: React.ReactNode }) {
  return <section className={`bg-gray-900/80 border border-gray-800 rounded-2xl ${className}`}>{children}</section>;
}

/** Top progress bar: Sign in → Choose → Pay & run → Report. */
export function Stepper({ steps }: { steps: { label: string; done: boolean }[] }) {
  const active = steps.findIndex((s) => !s.done);
  return (
    <ol className="grid grid-cols-4 gap-2">
      {steps.map((s, i) => {
        const state = s.done ? "done" : i === active ? "active" : "todo";
        return (
          <li key={s.label} className="flex flex-col gap-1.5">
            <div
              className={`h-1 rounded-full ${
                state === "done" ? "bg-emerald-500" : state === "active" ? "bg-blue-500" : "bg-gray-800"
              }`}
            />
            <span
              className={`text-[11px] font-medium ${
                state === "done" ? "text-emerald-300" : state === "active" ? "text-white" : "text-gray-500"
              }`}
            >
              {s.done ? "✓ " : `${i + 1}. `}
              {s.label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export type StepState = "todo" | "active" | "done" | "error" | "skipped";

/** Vertical timeline used while a run is in progress. */
export function Timeline({
  items,
}: {
  items: { title: string; state: StepState; detail?: React.ReactNode }[];
}) {
  return (
    <ol className="space-y-3">
      {items.map((item) => (
        <li key={item.title} className="flex gap-3">
          <span
            className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] ${
              item.state === "done"
                ? "bg-emerald-600 text-white"
                : item.state === "active"
                  ? "bg-blue-600 text-white"
                  : item.state === "error"
                    ? "bg-red-600 text-white"
                    : "bg-gray-800 text-gray-500"
            }`}
          >
            {item.state === "done" ? "✓" : item.state === "error" ? "!" : item.state === "active" ? <Spinner className="h-3 w-3" /> : "·"}
          </span>
          <div className="min-w-0">
            <p
              className={`text-sm ${
                item.state === "todo" || item.state === "skipped" ? "text-gray-500" : "text-gray-100"
              }`}
            >
              {item.title}
            </p>
            {item.detail && <div className="text-xs text-gray-400 mt-0.5 break-words">{item.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Turn wallet / network errors into short, actionable messages. */
export function friendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const msg = raw.split("\n")[0];
  if (/user (rejected|denied)|rejected the request/i.test(raw)) return "You cancelled the request in your wallet.";
  if (/exceeds balance|insufficient (funds|balance)|transfer amount exceeds/i.test(raw))
    return "Not enough test USDC or Sepolia ETH. Use “Get 100 test USDC”, and make sure the wallet has a little Sepolia ETH for gas.";
  if (/busy|rate-limited|high demand/i.test(raw)) return "The AI model is busy right now. Try again in a minute.";
  if (/not configured/i.test(raw)) return "AI reports are not configured on the API (AI_API_KEY / AI_MODEL).";
  return msg;
}
