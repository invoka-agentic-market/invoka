"use client";

import { useCallback, useState } from "react";
import { sepolia } from "wagmi/chains";
import { useConnection, useSendTransaction, useSwitchChain } from "wagmi";
import { Card, Pill, Spinner, friendlyError } from "@/components/ui";
import { WalletBar, type Session } from "@/components/WalletBar";
import { MarketServiceCard, useMarket, type MarketServiceView } from "@/components/MarketServices";

interface Form {
  label: string;
  description: string;
  price: string;
  payee: string;
  endpoint: string;
  mcp: string;
  a2a: string;
  code: string;
  source: string;
}

const EMPTY: Form = { label: "", description: "", price: "0.05", payee: "", endpoint: "", mcp: "", a2a: "", code: "", source: "" };

interface Outcome {
  kind: "check" | "listed" | "update" | "delist" | "error";
  text: string;
  problems?: Record<string, string> | null;
  records?: Record<string, string>;
  links?: { label: string; href: string }[];
}

const FIELDS: { key: keyof Form; label: string; hint: string; optional?: boolean }[] = [
  { key: "label", label: "Name", hint: "3–32 of a-z, 0-9 and -. Becomes <name>.market.<parent>." },
  { key: "description", label: "What it does", hint: "One or two sentences. Agents read this to pick a service." },
  { key: "price", label: "Price per call (USDC)", hint: "Paid with x402 on Base Sepolia." },
  { key: "payee", label: "Payee address", hint: "Who gets paid. Empty: your signed-in wallet.", optional: true },
  { key: "endpoint", label: "Endpoint (x402)", hint: "https URL. An unpaid POST {\"input\": …} must answer 402 with this price and payee." },
  { key: "mcp", label: "MCP endpoint", hint: "Optional.", optional: true },
  { key: "a2a", label: "A2A agent card", hint: "Optional.", optional: true },
  { key: "code", label: "Code hash (SHA-256)", hint: "Optional. Shown as declared by you: Invoka cannot verify a seller's code.", optional: true },
  { key: "source", label: "Source URL", hint: "Optional. Where buyers can read the code behind the hash.", optional: true },
];

function formFrom(s: MarketServiceView): Form {
  return {
    label: s.label,
    description: s.records.description ?? "",
    price: (s.price ?? "").split(" ")[0],
    payee: s.address ?? "",
    endpoint: s.endpoint ?? "",
    mcp: s.records["agent-endpoint[mcp]"] ?? "",
    a2a: s.records["agent-endpoint[a2a]"] ?? "",
    code: s.records["xyz.invoka.code"] ?? "",
    source: s.source ?? "",
  };
}

export default function MarketPage() {
  const [session, setSession] = useState<Session | null>(null);
  const onSession = useCallback((s: Session | null) => setSession(s), []);
  const { data, loading, reload } = useMarket();
  const [form, setForm] = useState<Form>(EMPTY);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const { chainId } = useConnection();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const signedIn = Boolean(session);
  const mine = (data?.services ?? []).filter((s) => data?.mine.includes(s.label));

  const post = async (url: string, body: unknown) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: res.ok, data: (await res.json()) as Record<string, unknown> };
  };

  const act = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setOutcome(null);
    try {
      await fn();
    } catch (err) {
      setOutcome({ kind: "error", text: friendlyError(err) });
    } finally {
      setBusy(null);
    }
  };

  const sendFromWallet = async (tx: { to: `0x${string}`; data: `0x${string}` }) => {
    if (chainId !== sepolia.id) await switchChainAsync({ chainId: sepolia.id });
    return sendTransactionAsync({ to: tx.to, data: tx.data, chainId: sepolia.id });
  };

  const check = () =>
    act("Checking…", async () => {
      const { ok, data: d } = await post("/api/market", { ...form, dryRun: true });
      if (!ok) {
        setOutcome({ kind: "error", text: String(d.error ?? "The check failed."), problems: d.problems as Record<string, string> });
        return;
      }
      setOutcome({
        kind: "check",
        text: `${d.name} is ready to list: the endpoint answered 402 with exactly this price and payee.`,
        records: d.records as Record<string, string>,
      });
    });

  const list = () =>
    act("Listing… (up to three Sepolia transactions)", async () => {
      const { ok, data: d } = await post("/api/market", form);
      if (!ok) {
        setOutcome({ kind: "error", text: String(d.error ?? "Listing failed."), problems: d.problems as Record<string, string> });
        return;
      }
      const txs = (d.txs as { step: string; link: string }[]) ?? [];
      setOutcome({ kind: "listed", text: `${d.name} is listed and owned by your wallet.`, links: txs.map((t) => ({ label: t.step, href: t.link })) });
      setForm(EMPTY);
      await reload();
    });

  const update = () =>
    act("Check your wallet…", async () => {
      const { ok, data: d } = await post("/api/market/update", form);
      if (!ok) {
        setOutcome({ kind: "error", text: String(d.error ?? "Update failed."), problems: d.problems as Record<string, string> });
        return;
      }
      const hash = await sendFromWallet(d.tx as { to: `0x${string}`; data: `0x${string}` });
      setOutcome({ kind: "update", text: `Your wallet sent the update of ${d.name}.`, links: [{ label: "Sepolia transaction", href: `https://sepolia.etherscan.io/tx/${hash}` }] });
      setEditing(null);
      setForm(EMPTY);
    });

  const delist = (label: string) =>
    act("Delisting…", async () => {
      const { ok, data: d } = await post("/api/market/delist", { label });
      if (!ok) throw new Error(String(d.error ?? "Delisting failed."));
      const txs = (d.txs as { step: string; link: string }[]) ?? [];
      const links = txs.map((t) => ({ label: t.step, href: t.link }));
      const clear = d.clear as { to: `0x${string}`; data: `0x${string}` } | null;
      if (clear && window.confirm(`${d.name} is off the market list. Also clear its price and endpoint from the name itself (one transaction from your wallet)?`)) {
        const hash = await sendFromWallet(clear);
        links.push({ label: "Records cleared by your wallet", href: `https://sepolia.etherscan.io/tx/${hash}` });
      }
      setOutcome({ kind: "delist", text: `${d.name} is delisted. The name stays yours.`, links });
      await reload();
    });

  const problems = outcome?.problems ?? null;
  const canList = data?.listing.ready && signedIn;

  return (
    <div className="min-h-screen">
      <header className="border-b border-gray-800 bg-gray-950/80 backdrop-blur sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-4">
          <a href="/app" className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-blue-500 to-emerald-400 flex items-center justify-center font-bold text-gray-950">i</div>
            <div>
              <div className="text-base font-bold text-white leading-tight">Invoka market</div>
              <div className="text-[11px] text-gray-400 leading-tight">Sell a service by its ENS name</div>
            </div>
          </a>
          <WalletBar onSession={onSession} />
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-6 space-y-6">
        <Card className="p-5 space-y-2">
          <h1 className="text-lg font-semibold text-white">Anyone can sell here</h1>
          <p className="text-sm text-gray-300">
            List a paid HTTP endpoint and it gets its own ENS name,{" "}
            <span className="font-mono text-blue-300">&lt;name&gt;.{data?.market || "market.<parent>"}</span>, owned by your wallet. The name
            carries your price, payee and endpoint. Buyer agents find it there, check that your 402 asks for exactly what the name says, and pay
            per call with x402. Invoka never holds your records: after listing, only your wallet can change them.
          </p>
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer">How your endpoint is called</summary>
            <ul className="list-disc pl-5 mt-2 space-y-1">
              <li>POST, content-type application/json, body <code>{"{\"input\": <text or JSON object>}"}</code>.</li>
              <li>Unpaid: answer 402 with a <code>PAYMENT-REQUIRED</code> header (base64 JSON, x402 v2, scheme exact, network eip155:84532, USDC <code>0x036C…CF7e</code>, payTo = your payee, amount = price × 10⁶).</li>
              <li>Paid (<code>PAYMENT-SIGNATURE</code> header): verify and settle with an x402 facilitator, answer 200 JSON with a <code>PAYMENT-RESPONSE</code> header. A string field <code>markdown</code> is shown as text.</li>
              <li>Example seller in this repo: <code>web/src/app/api/examples/ens-profile/route.ts</code>.</li>
            </ul>
          </details>
        </Card>

        {mine.length > 0 && (
          <Card className="p-5 space-y-3">
            <h2 className="text-base font-semibold text-white">Your listings</h2>
            {mine.map((s) => (
              <div key={s.name} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-800 p-3">
                <div>
                  <div className="font-mono text-sm text-blue-300">{s.name}</div>
                  <div className="text-xs text-gray-400">{s.price} · pays {s.address}</div>
                </div>
                <div className="flex gap-3 text-xs">
                  <button type="button" className="text-blue-300 hover:underline" disabled={!!busy}
                    onClick={() => { setEditing(s.label); setForm(formFrom(s)); setOutcome(null); }}>
                    Edit
                  </button>
                  <button type="button" className="text-red-300 hover:underline" disabled={!!busy} onClick={() => delist(s.label)}>Delist</button>
                  <a className="text-gray-400 hover:underline" href={`https://sepolia.app.ens.domains/${s.name}`} target="_blank" rel="noreferrer">ENS</a>
                </div>
              </div>
            ))}
          </Card>
        )}

        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-white">{editing ? `Update ${editing}` : "List your service"}</h2>
            {data && !data.listing.enabled && <Pill tone="neutral">listing is closed on this server</Pill>}
            {data?.listing.enabled && !data.ready && <Pill tone="warn">{data.market} is not set up on ENS yet</Pill>}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {FIELDS.map((f) => (
              <label key={f.key} className={`space-y-1 ${f.key === "description" ? "md:col-span-2" : ""}`}>
                <span className="text-xs text-gray-300">{f.label}{f.optional && <span className="text-gray-500"> (optional)</span>}</span>
                <input
                  value={form[f.key]}
                  disabled={f.key === "label" && Boolean(editing)}
                  onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                  className={`w-full rounded-lg bg-gray-900 border px-3 py-1.5 text-sm text-gray-100 ${problems?.[f.key] ? "border-red-700" : "border-gray-700"}`}
                />
                <span className={`block text-[11px] ${problems?.[f.key] ? "text-red-300" : "text-gray-500"}`}>{problems?.[f.key] ?? f.hint}</span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {!signedIn && <span className="text-xs text-gray-400">Sign in with your wallet to list.</span>}
            {!editing ? (
              <>
                <button type="button" onClick={check} disabled={!canList || !!busy} className="px-3 py-1.5 rounded-lg border border-gray-600 text-sm text-gray-200 hover:border-gray-400 disabled:opacity-50">
                  Check
                </button>
                <button type="button" onClick={list} disabled={!canList || !!busy} className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-sm font-semibold text-white disabled:opacity-50">
                  List it
                </button>
              </>
            ) : (
              <>
                <button type="button" onClick={update} disabled={!signedIn || !!busy} className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-sm font-semibold text-white disabled:opacity-50">
                  Sign the update in your wallet
                </button>
                <button type="button" onClick={() => { setEditing(null); setForm(EMPTY); }} className="text-xs text-gray-400 hover:text-white">Cancel</button>
              </>
            )}
            {busy && <span className="text-xs text-gray-300 flex items-center gap-1.5"><Spinner className="h-3 w-3" /> {busy}</span>}
          </div>
          {outcome && (
            <div className={`rounded-lg border p-3 text-sm space-y-2 ${outcome.kind === "error" ? "border-red-900 text-red-200" : "border-emerald-900 text-emerald-200"}`}>
              <p>{outcome.text}</p>
              {outcome.links?.map((l) => (
                <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="block text-xs text-blue-300 hover:underline">{l.label}</a>
              ))}
              {outcome.records && (
                <pre className="text-[11px] text-gray-300 overflow-x-auto">{JSON.stringify(outcome.records, null, 2)}</pre>
              )}
            </div>
          )}
        </Card>

        <Card className="p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-white">Third-party services</h2>
            <button type="button" onClick={reload} className="text-xs text-gray-400 hover:text-white flex items-center gap-1.5">
              {loading && <Spinner className="h-3 w-3" />} Refresh
            </button>
          </div>
          {data?.error && <p className="text-sm text-red-300">{data.error}</p>}
          {data && data.services.length === 0 && <p className="text-sm text-gray-400">Nobody has listed a service yet.</p>}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {data?.services.map((s) => <MarketServiceCard key={s.name} s={s} signedIn={signedIn} />)}
          </div>
        </Card>
      </main>
    </div>
  );
}
