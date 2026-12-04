"use client";

import { useCallback, useEffect, useState } from "react";
import { formatEther } from "viem";
import { baseSepolia } from "wagmi/chains";
import { useConnection, useSignTypedData, useSwitchChain } from "wagmi";
import { Card, Pill, Spinner, friendlyError, short } from "@/components/ui";
import { WalletBar, type Session } from "@/components/WalletBar";
import { reviveTypedData, type JsonTypedData } from "@/lib/typed-data";

interface Request {
  id: string;
  status: string;
  requester: string;
  requesterIsAgent: boolean;
  requesterName: string | null;
  payee: string;
  valueWei: string;
  requestedAt: number;
  releaseTime: number;
  checks: { payeeIsRequester: boolean; withinLimit: boolean; agentRole: boolean };
  approvable: boolean;
}

interface Approvals {
  configured: boolean;
  available: boolean;
  account: string | null;
  explorer: string;
  limitWei: string;
  viewer: string | null;
  owner?: string;
  viewerIsOwner?: boolean;
  relayReady?: boolean;
  timeLockSec?: number;
  budgetWei?: string;
  pending?: Request[];
  recent?: Request[];
}

type Decision = "approve" | "cancel";
interface Outcome {
  id: string;
  decision: Decision;
  link?: string;
  status?: string;
  error?: string;
}

const eth = (wei: string) => `${formatEther(BigInt(wei))} ETH`;
const utc = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const STATUS: Record<string, { label: string; tone: "good" | "warn" | "bad" | "neutral" | "accent" }> = {
  PENDING: { label: "waiting for the owner", tone: "accent" },
  COMPLETED: { label: "approved and paid", tone: "good" },
  CANCELLED: { label: "cancelled", tone: "neutral" },
  FAILED: { label: "failed", tone: "bad" },
};

export default function ApprovalsPage() {
  const [data, setData] = useState<Approvals | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<{ id: string; decision: Decision; label: string } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const { address, chainId } = useConnection();
  const { switchChainAsync } = useSwitchChain();
  const { mutateAsync: signTypedData } = useSignTypedData();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/approvals", { cache: "no-store" });
      setData((await res.json()) as Approvals);
      setLoadError(null);
    } catch (err) {
      setLoadError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, session?.address]);

  const owner = data?.viewerIsOwner === true;
  const walletIsOwner = Boolean(owner && address && data?.owner && address.toLowerCase() === data.owner.toLowerCase());
  const canDecide = owner && walletIsOwner && data?.relayReady === true;

  const decide = async (request: Request, decision: Decision) => {
    if (!canDecide || busy) return;
    setOutcome(null);
    try {
      setBusy({ id: request.id, decision, label: "Preparing…" });
      const prep = await fetch("/api/approvals/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: request.id, decision }),
      });
      const prepared = await prep.json();
      if (!prep.ok) throw new Error(prepared.error ?? `Could not prepare (${prep.status})`);

      // The signature is for Base Sepolia, where the account lives; wallets sign only for the active chain.
      if (chainId !== baseSepolia.id) {
        setBusy({ id: request.id, decision, label: "Switch to Base Sepolia…" });
        await switchChainAsync({ chainId: baseSepolia.id });
      }
      setBusy({ id: request.id, decision, label: "Check your wallet…" });
      const typed = reviveTypedData(prepared.typedData as JsonTypedData);
      const signature = await signTypedData(typed as Parameters<typeof signTypedData>[0]);

      setBusy({ id: request.id, decision, label: decision === "approve" ? "Sending the approval…" : "Sending the cancel…" });
      const res = await fetch("/api/approvals/relay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: request.id, decision, params: prepared.params, signature }),
      });
      const relayed = await res.json();
      if (!res.ok) throw new Error(relayed.error ?? `Relay failed (${res.status})`);
      setOutcome({ id: request.id, decision, link: relayed.link, status: relayed.status });
      await load();
    } catch (err) {
      setOutcome({ id: request.id, decision, error: friendlyError(err) });
    } finally {
      setBusy(null);
    }
  };

  const pending = data?.pending ?? [];
  const recent = data?.recent ?? [];

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-gray-800/80 bg-gray-950/85 backdrop-blur">
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-blue-500 to-emerald-400 flex items-center justify-center font-bold text-gray-950">
              i
            </div>
            <div>
              <div className="text-base font-bold text-white leading-tight">Invoka</div>
              <div className="text-[11px] text-gray-400 leading-tight">Approvals</div>
            </div>
          </a>
          <div className="flex flex-wrap items-center justify-end gap-3">
            <a href="/app" className="text-xs text-gray-300 hover:text-white">App</a>
            <a href="/transparency" className="text-xs text-gray-300 hover:text-white">Transparency</a>
            <WalletBar onSession={setSession} />
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 py-6 space-y-6">
        <section className="space-y-2">
          <h1 className="text-2xl font-bold tracking-tight text-white">Approvals</h1>
          <p className="max-w-3xl text-sm leading-relaxed text-gray-300">
            The buyer agent can ask the lab&apos;s governed account for ETH (for gas and Uniswap swaps), but it cannot
            move the money. Each request waits here for the lab owner. Approving takes your wallet&apos;s signature; the
            lab&apos;s relayer then sends it, and the account checks that the signature is the owner&apos;s before it pays.
          </p>
          {data?.account && (
            <p className="text-xs text-gray-500">
              Governed account{" "}
              <a className="font-mono text-blue-300 hover:underline" href={`${data.explorer}/address/${data.account}`} target="_blank" rel="noreferrer">
                {short(data.account)} ↗
              </a>{" "}
              on Base Sepolia
              {data.budgetWei && <> · holds {Number(formatEther(BigInt(data.budgetWei))).toFixed(5)} ETH</>}
              {data.timeLockSec ? <> · {data.timeLockSec / 3600}-hour timelock</> : null}
              {data.owner && <> · owner <span className="font-mono">{short(data.owner)}</span></>}
            </p>
          )}
        </section>

        {data?.available && (
          <div className={`rounded-xl border p-3 text-sm ${owner ? "border-emerald-900 bg-emerald-950/30 text-emerald-200" : "border-gray-800 bg-gray-900/60 text-gray-300"}`}>
            {!owner ? (
              <>
                <span className="font-medium">Only the lab owner can approve.</span>{" "}
                <span className="text-gray-400">
                  {session ? "You can follow each request here." : "Sign in with the owner's wallet to approve or cancel."}
                </span>
              </>
            ) : !walletIsOwner ? (
              "You are signed in as the owner. Connect the same wallet to sign."
            ) : !data.relayReady ? (
              "You are the owner, but this server has no relayer for signed approvals yet."
            ) : (
              "You are the lab owner. Approve pays the agent now; Cancel closes the request. Both take one signature, no gas."
            )}
          </div>
        )}

        {loading && !data && (
          <p className="text-sm text-gray-400 flex items-center gap-2"><Spinner /> Reading the account…</p>
        )}
        {loadError && <p className="text-sm text-red-300">{loadError}</p>}
        {data && !data.configured && <p className="text-sm text-gray-400">Approvals are not set up on this server.</p>}
        {data && data.configured && !data.available && (
          <p className="text-sm text-amber-300">The governed account could not be read right now. Try again in a moment.</p>
        )}

        {data?.available && (
          <Card className="p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-white">Waiting for the owner</h2>
              <button type="button" onClick={() => void load()} className="text-xs text-gray-400 hover:text-white flex items-center gap-1.5">
                {loading && <Spinner className="h-3 w-3" />} Refresh
              </button>
            </div>
            {pending.length === 0 && <p className="text-sm text-gray-400">No requests are waiting.</p>}
            <ul className="space-y-3">
              {pending.map((r) => {
                const mine = busy?.id === r.id;
                const result = outcome?.id === r.id ? outcome : null;
                return (
                  <li key={r.id} className="rounded-xl border border-gray-800 bg-gray-950/40 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm text-gray-400">#{r.id}</span>
                        <span className="text-lg font-semibold text-white">{eth(r.valueWei)}</span>
                      </div>
                      <Pill tone={STATUS.PENDING.tone}>{STATUS.PENDING.label}</Pill>
                    </div>
                    <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
                      <div className="flex justify-between gap-2">
                        <dt className="text-gray-500">Asked by</dt>
                        <dd className="text-right text-gray-200">
                          {r.requesterName ?? <span className="font-mono">{short(r.requester)}</span>}{" "}
                          {r.requesterIsAgent && <span className="text-emerald-300">(buyer agent)</span>}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-gray-500">Pays</dt>
                        <dd className="text-right font-mono text-gray-200">{short(r.payee)}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-gray-500">Asked</dt>
                        <dd className="text-right text-gray-200">{utc(r.requestedAt)}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-gray-500">Timelock ends</dt>
                        <dd className="text-right text-gray-200">{utc(r.releaseTime)}</dd>
                      </div>
                    </dl>
                    <ul className="flex flex-wrap gap-1.5">
                      <Check ok={r.checks.agentRole} text="asked by a buyer agent" />
                      <Check ok={r.checks.payeeIsRequester} text="pays the agent that asked" />
                      <Check ok={r.checks.withinLimit} text={`at most ${eth(data.limitWei)}`} />
                    </ul>
                    {owner && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={!canDecide || !r.approvable || Boolean(busy)}
                          onClick={() => void decide(r, "approve")}
                          className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-800 disabled:text-gray-500 text-white text-sm font-semibold flex items-center gap-2"
                        >
                          {mine && busy?.decision === "approve" && <Spinner />}
                          {mine && busy?.decision === "approve" ? busy.label : "Approve"}
                        </button>
                        <button
                          type="button"
                          disabled={!canDecide || Boolean(busy)}
                          onClick={() => void decide(r, "cancel")}
                          className="px-4 py-2 rounded-lg border border-gray-700 hover:border-red-500 disabled:opacity-50 text-gray-200 text-sm flex items-center gap-2"
                        >
                          {mine && busy?.decision === "cancel" && <Spinner />}
                          {mine && busy?.decision === "cancel" ? busy.label : "Cancel"}
                        </button>
                        {!r.approvable && <span className="text-xs text-amber-300">This request fails a check, so it can only be cancelled.</span>}
                      </div>
                    )}
                    {result?.error && <p className="text-xs text-red-300">{result.error}</p>}
                  </li>
                );
              })}
            </ul>
            {outcome && !outcome.error && (
              <p className="rounded-lg border border-emerald-900 bg-emerald-950/30 p-3 text-sm text-emerald-200">
                Request #{outcome.id} {outcome.decision === "approve"
                  ? outcome.status === "COMPLETED" ? "approved: the account paid the agent." : `sent (status ${outcome.status}).`
                  : outcome.status === "CANCELLED" ? "cancelled." : `sent (status ${outcome.status}).`}{" "}
                {outcome.link && (
                  <a className="text-emerald-300 hover:underline" href={outcome.link} target="_blank" rel="noreferrer">
                    Transaction on Basescan ↗
                  </a>
                )}
              </p>
            )}
          </Card>
        )}

        {data?.available && recent.length > 0 && (
          <Card className="p-5 space-y-3">
            <h2 className="text-base font-semibold text-white">Recent decisions</h2>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500">
                  <th className="py-1 pr-3 font-normal">Request</th>
                  <th className="py-1 pr-3 font-normal">Amount</th>
                  <th className="py-1 pr-3 font-normal">Asked by</th>
                  <th className="py-1 pr-3 font-normal">Asked</th>
                  <th className="py-1 font-normal text-right">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((r) => (
                  <tr key={r.id} className="border-t border-gray-800">
                    <td className="py-1.5 pr-3 font-mono text-gray-400">#{r.id}</td>
                    <td className="py-1.5 pr-3 text-gray-200">{eth(r.valueWei)}</td>
                    <td className="py-1.5 pr-3 text-gray-300">{r.requesterName ?? <span className="font-mono">{short(r.requester)}</span>}</td>
                    <td className="py-1.5 pr-3 text-gray-400">{utc(r.requestedAt)}</td>
                    <td className="py-1.5 text-right"><Pill tone={STATUS[r.status]?.tone ?? "neutral"}>{STATUS[r.status]?.label ?? r.status.toLowerCase()}</Pill></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}

        <p className="text-xs text-gray-500 max-w-3xl">
          Read live from the account on Base Sepolia. The agent&apos;s role can only ask; a wallet without that role is
          refused by the account itself. Before relaying an approval, this server also checks that the request pays the
          agent that asked and stays within {data ? eth(data.limitWei) : "the limit"}. The full record is on the{" "}
          <a className="text-blue-300 hover:underline" href="/transparency#bloxchain">Transparency</a> page.
        </p>
      </main>
    </div>
  );
}

function Check({ ok, text }: { ok: boolean; text: string }) {
  return (
    <li className={`rounded-full border px-2 py-0.5 text-[11px] ${ok ? "border-emerald-900 text-emerald-300" : "border-red-900 text-red-300"}`}>
      {ok ? "✓" : "✗"} {text}
    </li>
  );
}
