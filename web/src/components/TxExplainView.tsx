"use client";

import React, { useState } from "react";
import type { TxCall, TxExplainApiResponse, TxParty } from "@/types/txexplain";

function explorerAddress(explorerTx: string, address: string): string {
  return explorerTx.replace(/\/tx\/[^/]+$/, `/address/${address}`);
}

function Party({ party, explorer }: { party: TxParty | null; explorer: string }) {
  if (!party) return <span className="text-gray-500">—</span>;
  const name = party.ens ?? party.label;
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      {name && <span className="font-medium text-gray-100">{name}</span>}
      <a
        href={explorerAddress(explorer, party.address)}
        target="_blank"
        rel="noreferrer"
        className="font-mono text-xs text-blue-300 hover:underline break-all"
      >
        {name ? `${party.address.slice(0, 6)}…${party.address.slice(-4)}` : party.address}
      </a>
      {party.role && <span className="text-[11px] text-emerald-300">{party.role}</span>}
      {party.ens && <span className="text-[10px] uppercase tracking-wide text-gray-500">ENS</span>}
    </span>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-3 py-2 border-b border-gray-800/70 last:border-0">
      <dt className="text-xs text-gray-500 pt-0.5">{label}</dt>
      <dd className="text-sm text-gray-200 min-w-0">{children}</dd>
    </div>
  );
}

function CallTree({ call, depth = 0 }: { call: TxCall; depth?: number }) {
  return (
    <li className={depth ? "ml-4 border-l border-gray-800 pl-3" : ""}>
      <div className="flex flex-wrap items-baseline gap-2">
        <code className="text-xs text-blue-200">{call.name ?? call.selector}</code>
        {call.source === "lookup" && <span className="text-[10px] text-amber-300">name from public database</span>}
      </div>
      {call.description && <p className="text-sm text-gray-300">{call.description}</p>}
      {call.inner_calls && call.inner_calls.length > 0 && (
        <ul className="mt-2 space-y-2">
          {call.inner_calls.map((inner, i) => (
            <CallTree key={i} call={inner} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

const STATUS = {
  success: { text: "Succeeded", cls: "bg-emerald-950/70 text-emerald-300 border-emerald-800" },
  failed: { text: "Failed (reverted)", cls: "bg-red-950/70 text-red-300 border-red-800" },
  pending: { text: "Pending", cls: "bg-amber-950/70 text-amber-300 border-amber-800" },
} as const;

/** explain-tx result: headline, AI summary, who/what/cost, transfers, the decoded call. */
export function TxExplainView({ response }: { response: TxExplainApiResponse }) {
  const r = response.results;
  const tx = r.transaction;
  const [raw, setRaw] = useState(false);
  const status = STATUS[tx.status] ?? STATUS.pending;
  const when = tx.timestamp ? new Date(tx.timestamp).toUTCString().replace("GMT", "UTC") : null;

  return (
    <div className="space-y-4">
      <section className="bg-gray-900/80 border border-gray-800 rounded-2xl p-6 space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className={`px-2 py-0.5 rounded-full border ${status.cls}`}>{status.text}</span>
          <span className="px-2 py-0.5 rounded-full border border-gray-700 bg-gray-800/80 text-gray-300">{tx.chain_name}</span>
          {tx.block !== null && <span className="text-gray-500">block {tx.block.toLocaleString()}</span>}
          {when && <span className="text-gray-500">· {when}</span>}
          <a href={tx.explorer_url} target="_blank" rel="noreferrer" className="ml-auto text-blue-300 hover:underline">
            View on explorer ↗
          </a>
        </div>
        <h3 className="text-xl font-semibold leading-snug text-white">{r.headline}</h3>
        {r.ai_summary?.text && (
          <div className="rounded-xl border border-blue-900/60 bg-blue-950/30 p-4">
            <p className="text-sm leading-relaxed text-gray-100">{r.ai_summary.text}</p>
            <p className="mt-2 text-[11px] text-gray-500">
              AI summary ({r.ai_summary.model}), written from the decoded facts below.
            </p>
          </div>
        )}
        {r.ai_summary?.error && <p className="text-xs text-amber-300">{r.ai_summary.error}</p>}
        <p className="font-mono text-[11px] text-gray-500 break-all">{tx.hash}</p>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="bg-gray-900/80 border border-gray-800 rounded-2xl p-5">
          <h4 className="text-sm font-semibold text-white mb-2">Who and what it cost</h4>
          <dl>
            <Fact label="From"><Party party={tx.from} explorer={tx.explorer_url} /></Fact>
            {tx.to ? (
              <Fact label={tx.to.is_contract ? "To (contract)" : "To"}>
                <Party party={tx.to} explorer={tx.explorer_url} />
              </Fact>
            ) : (
              <Fact label="Created"><Party party={tx.contract_created} explorer={tx.explorer_url} /></Fact>
            )}
            {tx.value_wei !== "0" && <Fact label="ETH sent">{tx.value}</Fact>}
            <Fact label="Fee">
              {tx.fee ?? "—"}
              {tx.l1_fee_wei && <span className="text-xs text-gray-500"> (incl. L1 data fee)</span>}
            </Fact>
            {tx.gas_used !== null && <Fact label="Gas used">{tx.gas_used.toLocaleString()}</Fact>}
            {tx.nonce !== null && <Fact label="Nonce">{tx.nonce}</Fact>}
          </dl>
        </section>

        <section className="bg-gray-900/80 border border-gray-800 rounded-2xl p-5">
          <h4 className="text-sm font-semibold text-white mb-2">What moved</h4>
          {r.transfers.length === 0 ? (
            <p className="text-sm text-gray-400">No token transfers were logged.</p>
          ) : (
            <ul className="space-y-3">
              {r.transfers.map((t, i) => (
                <li key={i} className="rounded-lg border border-gray-800 bg-gray-950/50 p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-base font-semibold text-white">
                      {t.amount ?? `#${t.token_id}`}
                      {t.standard === "ERC-721" && <span className="ml-1 text-xs text-gray-400">{t.token.symbol}</span>}
                    </span>
                    <span className="text-[10px] uppercase tracking-wide text-gray-500">{t.standard}</span>
                  </div>
                  <div className="mt-1 flex flex-col gap-0.5 text-xs text-gray-400">
                    <span>from <Party party={t.from} explorer={tx.explorer_url} /></span>
                    <span>to <Party party={t.to} explorer={tx.explorer_url} /></span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {r.events.length > 0 && (
            <ul className="mt-4 space-y-1.5 text-xs text-gray-400">
              {r.events.map((e, i) => (
                <li key={i} className="flex gap-2">
                  <span className="text-gray-600">{e.name}</span>
                  <span>{e.description}</span>
                </li>
              ))}
            </ul>
          )}
          {r.unknown_log_count > 0 && (
            <p className="mt-3 text-xs text-gray-500">{r.unknown_log_count} other event(s) were not decoded.</p>
          )}
        </section>
      </div>

      {r.call && (
        <section className="bg-gray-900/80 border border-gray-800 rounded-2xl p-5">
          <h4 className="text-sm font-semibold text-white mb-3">The call, decoded</h4>
          <ul className="space-y-2">
            <CallTree call={r.call} />
          </ul>
        </section>
      )}

      <section className="bg-gray-900/80 border border-gray-800 rounded-2xl p-5">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-white">Step by step</h4>
          <button type="button" onClick={() => setRaw((v) => !v)} className="text-xs text-blue-300 hover:underline">
            {raw ? "Hide" : "Show"} decoded JSON
          </button>
        </div>
        <ul className="mt-2 space-y-1 text-sm text-gray-300">
          {r.explanation.map((line, i) => (
            <li key={i} className={line.startsWith("  ") ? "pl-5 text-gray-400" : ""}>
              {line.trim()}
            </li>
          ))}
        </ul>
        {r.warnings.length > 0 && (
          <ul className="mt-3 space-y-1 text-xs text-amber-300">
            {r.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        )}
        {raw && (
          <pre className="mt-3 max-h-96 overflow-auto rounded-lg bg-gray-950 p-3 text-[11px] text-gray-400">
            {JSON.stringify(r, null, 2)}
          </pre>
        )}
      </section>
    </div>
  );
}
