"use client";

import React from "react";
import { Spinner } from "@/components/ui";

/** The checklist /api/run returns (lib/trust.ts), as the browser receives it. */
export interface TrustView {
  name: string;
  ok: boolean;
  reason: string | null;
  checks: {
    id: "name" | "code" | "terms" | "cap";
    title: string;
    ok: boolean;
    detail: string;
    mismatches: { field: string; ens: string; service: string }[];
  }[];
}

const TITLES = ["ENS name resolves", "Running code matches ENS", "Payment terms match ENS", "Within the agent's cap"];

function Mark({ state }: { state: "ok" | "fail" | "pending" }) {
  if (state === "pending") return <Spinner className="h-4 w-4 text-blue-300" />;
  return (
    <span
      aria-hidden
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
        state === "ok" ? "bg-emerald-500/20 text-emerald-300" : "bg-red-500/25 text-red-300"
      }`}
    >
      {state === "ok" ? "✓" : "✕"}
    </span>
  );
}

/**
 * The buyer agent's four checks before it pays, as large, readable steps: green when they pass, and
 * a red "Refused to pay" panel with the ENS value and the service's value side by side when one fails.
 * While a run starts (no result yet) the four steps show as pending.
 */
export function TrustChecklist({ trust, pending = false }: { trust: TrustView | null; pending?: boolean }) {
  if (!trust && !pending) return null;
  const refused = trust ? !trust.ok : false;
  return (
    <section
      aria-label="Checks before paying"
      className={`rounded-xl border p-3 ${refused ? "border-red-700 bg-red-950/40" : "border-gray-800 bg-gray-900/40"}`}
    >
      {refused ? (
        <div className="mb-3 flex items-start gap-2">
          <span aria-hidden className="mt-0.5 rounded-md bg-red-600 px-2 py-0.5 text-xs font-bold uppercase tracking-wide text-white">
            Refused to pay
          </span>
          <p className="text-xs leading-relaxed text-red-100">
            The agent signed nothing and paid nothing: what {trust!.name} offers does not match its ENS name.
          </p>
        </div>
      ) : (
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
          {trust ? "Checked before paying" : "Checking before paying…"}
        </h3>
      )}
      <ol className="space-y-2">
        {(trust?.checks ?? TITLES.map(() => null)).map(
          (full: TrustView["checks"][number] | null, i: number) => {
            const state = full ? (full.ok ? "ok" : "fail") : "pending";
            return (
              <li key={i} className={`rounded-lg ${state === "fail" ? "border border-red-800 bg-red-950/60 p-2" : "px-1"}`}>
                <div className="flex items-center gap-2">
                  <Mark state={state} />
                  <span className={`text-sm font-medium ${state === "fail" ? "text-red-100" : state === "ok" ? "text-gray-100" : "text-gray-400"}`}>
                    {i + 1}. {full?.title ?? TITLES[i]}
                  </span>
                </div>
                {full && (
                  <p className={`ml-7 mt-0.5 break-all text-[11px] leading-relaxed ${full.ok ? "text-gray-500" : "text-red-200/90"}`}>
                    {full.detail}
                  </p>
                )}
                {full && full.mismatches.length > 0 && (
                  <div className="ml-7 mt-2 grid grid-cols-[auto_1fr_1fr] gap-x-3 gap-y-1 text-[11px]">
                    <span />
                    <span className="font-semibold uppercase tracking-wide text-sky-300">ENS says</span>
                    <span className="font-semibold uppercase tracking-wide text-red-300">Service says</span>
                    {full.mismatches.map((m) => (
                      <React.Fragment key={m.field}>
                        <span className="text-gray-400">{m.field}</span>
                        <code className="break-all rounded bg-sky-950/60 px-1.5 py-0.5 font-mono text-sky-100">{m.ens}</code>
                        <code className="break-all rounded bg-red-900/60 px-1.5 py-0.5 font-mono text-red-100">{m.service}</code>
                      </React.Fragment>
                    ))}
                  </div>
                )}
              </li>
            );
          },
        )}
      </ol>
    </section>
  );
}
