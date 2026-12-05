"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Pill, Spinner, friendlyError, short } from "@/components/ui";
import { Markdown } from "@/components/Markdown";

export interface MarketServiceView {
  name: string;
  label: string;
  price: string | null;
  address: string | null;
  seller: string | null;
  sellerEns: string | null;
  endpoint: string | null;
  codeStatus: "self-declared" | "none";
  source: string | null;
  records: Record<string, string | null>;
}

export interface MarketDirectory {
  market: string;
  ready: boolean;
  services: MarketServiceView[];
  listing: { enabled: boolean; ready: boolean; minPrice: string; maxPrice: string; maxPerWallet: number };
  mine: string[];
  error?: string;
}

interface Step {
  title: string;
  detail: string;
  link?: string;
}

interface RunResult {
  result?: unknown;
  steps?: Step[];
  error?: string;
  settlement?: { transaction?: string; network?: string } | null;
}

export function useMarket() {
  const [data, setData] = useState<MarketDirectory | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/market", { cache: "no-store" });
      setData((await res.json()) as MarketDirectory);
    } catch (err) {
      setData({ market: "", ready: false, services: [], listing: { enabled: false, ready: false, minPrice: "", maxPrice: "", maxPerWallet: 0 }, mine: [], error: friendlyError(err) });
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, loading, reload: load };
}

function resultText(result: unknown): { markdown: string | null; json: string } {
  const markdown = result && typeof result === "object" && typeof (result as { markdown?: unknown }).markdown === "string"
    ? (result as { markdown: string }).markdown
    : null;
  return { markdown, json: JSON.stringify(result, null, 2) };
}

/** One third-party service: what ENS says about it, and a box to call it through the buyer agent. */
export function MarketServiceCard({ s, signedIn, onPaid }: { s: MarketServiceView; signedIn: boolean; onPaid?: () => void }) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<RunResult | null>(null);

  const call = async () => {
    setBusy(true);
    setRun(null);
    try {
      let value: unknown = input.trim();
      if (typeof value === "string" && /^[[{]/.test(value)) {
        try {
          value = JSON.parse(value);
        } catch {
          // keep it as text
        }
      }
      const res = await fetch(`/api/market/run?name=${encodeURIComponent(s.name)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: value }),
      });
      const data = (await res.json()) as RunResult;
      setRun(data);
      if (res.ok) onPaid?.();
    } catch (err) {
      setRun({ error: friendlyError(err) });
    } finally {
      setBusy(false);
    }
  };
  const out = run?.result !== undefined ? resultText(run.result) : null;

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-950/40 p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wide text-amber-300/80">Third-party</div>
          <div className="font-mono text-sm text-blue-300 break-all">{s.name}</div>
          <p className="text-xs text-gray-400 mt-1">{s.records.description}</p>
        </div>
        <span className="text-sm font-semibold text-white">{s.price}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Pill tone="warn">third-party</Pill>
        <Pill tone="neutral">seller {s.sellerEns ?? short(s.seller)}</Pill>
        {s.address && s.seller && s.address.toLowerCase() !== s.seller.toLowerCase() && <Pill tone="neutral">pays {short(s.address)}</Pill>}
        <span title="Invoka compares first-party code hashes with the code that runs. A seller's hash is only their own claim.">
          <Pill tone="neutral">{s.codeStatus === "self-declared" ? "self-declared code hash" : "no code hash"}</Pill>
        </span>
        {s.source && (
          <a href={s.source} target="_blank" rel="noreferrer" className="text-[11px] text-blue-300 hover:underline self-center">source</a>
        )}
      </div>
      <div className="flex gap-2">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder='Input: text, or JSON like {"name": "vitalik.eth"}'
          className="flex-1 rounded-lg bg-gray-900 border border-gray-700 px-3 py-1.5 text-sm text-gray-100 placeholder:text-gray-500"
        />
        <button
          type="button"
          onClick={call}
          disabled={busy || !signedIn}
          title={signedIn ? undefined : "Sign in first: the buyer agent pays on your behalf."}
          className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold disabled:opacity-50 flex items-center gap-1.5"
        >
          {busy && <Spinner className="h-3 w-3" />} Pay {s.price} & run
        </button>
      </div>
      {run && (
        <div className="space-y-2">
          {run.steps && run.steps.length > 0 && (
            <ol className="text-xs text-gray-400 space-y-1 list-decimal pl-5">
              {run.steps.map((st, i) => (
                <li key={i}>
                  <span className="text-gray-200">{st.title}</span>: {st.detail}
                  {st.link && <> · <a className="text-blue-300 hover:underline" href={st.link} target="_blank" rel="noreferrer">tx</a></>}
                </li>
              ))}
            </ol>
          )}
          {run.error && <p className="text-sm text-red-300">{run.error}</p>}
          {out && (
            <div className="rounded-lg border border-gray-800 bg-gray-900 p-3 text-sm text-gray-200 space-y-2">
              {out.markdown && <Markdown text={out.markdown} />}
              <details>
                <summary className="cursor-pointer text-xs text-gray-500">JSON</summary>
                <pre className="text-[11px] text-gray-300 overflow-x-auto">{out.json}</pre>
              </details>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The third-party part of the catalog, for the app page. Renders nothing when nobody has listed yet. */
export function MarketServices({ signedIn, onPaid }: { signedIn: boolean; onPaid?: () => void }) {
  const { data, loading, reload } = useMarket();
  if (!data || (!data.services.length && !data.listing?.enabled)) return null;
  return (
    <Card className="p-5 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white">From other sellers</h2>
          <p className="text-xs text-gray-400">
            Listed under <span className="font-mono text-gray-300">{data.market}</span> by their own wallets. The buyer agent checks price,
            payee and token against each name&apos;s ENS records before it pays.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {data.listing?.enabled && <a href="/market" className="text-xs text-blue-300 hover:underline">List your service</a>}
          <button type="button" onClick={reload} className="text-xs text-gray-400 hover:text-white flex items-center gap-1.5">
            {loading && <Spinner className="h-3 w-3" />} Refresh
          </button>
        </div>
      </div>
      {data.services.length === 0 ? (
        <p className="text-sm text-gray-400">No third-party services yet.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {data.services.map((s) => <MarketServiceCard key={s.name} s={s} signedIn={signedIn} onPaid={onPaid} />)}
        </div>
      )}
    </Card>
  );
}
