"use client";

import React, { useCallback, useEffect, useState } from "react";
import { formatEther, formatUnits } from "viem";
import { Card, Pill, Spinner, friendlyError, short } from "@/components/ui";
import { PendingApprovals } from "@/components/PendingApprovals";

/** GET /api/agent-info: the agent that pays for this visitor (their own, or the house agent). */
export interface AgentInfo {
  enabled: boolean;
  name: string;
  kind?: "house" | "user";
  address?: string;
  nameVerified?: boolean;
  balance?: string | null;
  symbol?: string;
  network?: string;
  maxPerRun?: string;
  funding?: "auto" | "swap" | "off";
  fundingSwap?: { hash: string; ethInWei: string; tokenOutUnits: string; block: string } | null;
  ethBalanceWei?: string | null;
  ensUpdates?: boolean;
  topUp?: { enabled: boolean; belowWei: string; account: string | null };
}

interface OwnAgent {
  name: string;
  label: string;
  address: string;
  owner: string;
  ready: boolean;
  nameVerified: boolean;
  maxPerRun: string;
  lastPurchase: string | null;
  usdcUnits: string | null;
  ethWei: string | null;
  ensApp: string;
  explorer: string;
}

interface Me {
  enabled: boolean;
  available?: boolean;
  namespace?: string;
  choices?: string[];
  house?: { name: string; address: string | null };
  agent?: OwnAgent | null;
  error?: string;
}

interface TxLink {
  step?: string;
  asset?: string;
  hash: string;
  link: string;
}

const FAUCET = "https://faucet.circle.com";
const usdc = (units: string | null) => (units === null ? "…" : Number(formatUnits(BigInt(units), 6)).toFixed(2));
const eth = (wei: string | null) => (wei === null ? "…" : Number(formatEther(BigInt(wei))).toFixed(5));

function lastPurchaseText(value: string | null): { text: string; link?: string } | null {
  if (!value) return null;
  try {
    const p = JSON.parse(value) as { service?: string; amount?: string; tx?: string; at?: string };
    return {
      text: `${p.amount ?? ""} to ${p.service?.split(".")[0] ?? "a service"}${p.at ? `, ${p.at.slice(0, 10)}` : ""}`,
      link: p.tx ? `https://sepolia.basescan.org/tx/${p.tx}` : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * "Your buyer agent": the agent that pays services for this user. With personal agents on
 * (USER_AGENTS=1), a signed-in user can create their own agent here, fund it, and withdraw from it.
 * Everyone else uses the house agent.
 */
export function BuyerAgentCard({
  info,
  signedIn,
  onChange,
}: {
  info: AgentInfo | null;
  signedIn: boolean;
  onChange: () => void | Promise<void>;
}) {
  const [me, setMe] = useState<Me | null>(null);
  const loadMe = useCallback(async () => {
    try {
      const res = await fetch("/api/agents/me", { cache: "no-store" });
      setMe(res.status === 404 ? { enabled: false } : ((await res.json()) as Me));
    } catch {
      setMe(null);
    }
  }, []);

  // The paying agent depends on who is signed in.
  useEffect(() => {
    void onChange();
  }, [signedIn, onChange]);
  // The page reloads `info` after each run: read the personal agent's balances again too.
  useEffect(() => {
    void loadMe();
  }, [info, loadMe]);

  const own = me?.agent ?? null;
  const personal = Boolean(me?.enabled && me.available);
  const usingOwn = info?.kind === "user";

  return (
    <Card className="p-4 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">Your buyer agent</h2>
        {info?.enabled ? (
          <Pill tone={info.nameVerified ? "good" : "warn"}>
            {info.nameVerified ? "name verified on ENS" : "name not on ENS yet"}
          </Pill>
        ) : (
          <Pill tone="bad">not configured</Pill>
        )}
      </div>
      {personal && signedIn && !usingOwn && (
        <p className="text-[11px] text-gray-400">You&apos;re using the house agent. It pays for visitors without their own agent.</p>
      )}
      <div className="font-mono text-xs text-emerald-300 break-all">
        {usingOwn && own ? (
          <a href={own.ensApp} target="_blank" rel="noreferrer" className="hover:text-emerald-200">{info?.name} ↗</a>
        ) : (
          info?.name ?? "—"
        )}
      </div>
      {usingOwn && own ? <OwnAgentDetails agent={own} info={info} onChange={async () => { await loadMe(); await onChange(); }} /> : <HouseDetails info={info} />}
      {personal && signedIn && !usingOwn && (
        <CreateAgent me={me!} pending={own && !own.ready ? own : null} onCreated={async () => { await loadMe(); await onChange(); }} />
      )}
      {/* Bloxchain top-ups go to the house agent only. */}
      {!usingOwn && <PendingApprovals refreshKey={info} />}
      {!usingOwn && (
        <p className="text-[11px] text-gray-500">
          Pays services with x402 after checking their ENS records. It never pays more than its limit. It can
          first buy the USDC it needs on Uniswap with ETH.
        </p>
      )}
    </Card>
  );
}

function HouseDetails({ info }: { info: AgentInfo | null }) {
  if (!info?.enabled) return <p className="text-xs text-gray-400">Paying services is not set up on this server yet.</p>;
  return (
    <dl className="grid grid-cols-2 gap-y-1 text-xs">
      <dt className="text-gray-500">Balance</dt>
      <dd className="text-right text-gray-200">
        {info.balance ?? "…"} {info.symbol} <span className="text-gray-500">({info.network})</span>
      </dd>
      <dt className="text-gray-500">Limit per run</dt>
      <dd className="text-right text-gray-200">{info.maxPerRun} USDC</dd>
      <dt className="text-gray-500">Address</dt>
      <dd className="text-right font-mono text-gray-400">{short(info.address)}</dd>
      {info.funding && (
        <>
          <dt className="text-gray-500">Uniswap funding</dt>
          <dd className="text-right text-gray-200">
            {info.funding === "swap" ? "every run" : info.funding === "off" ? "off" : "when short"}
          </dd>
        </>
      )}
      {info.ethBalanceWei != null && (
        <>
          <dt className="text-gray-500">ETH for gas</dt>
          <dd className="text-right text-gray-200">{Number(formatEther(BigInt(info.ethBalanceWei))).toFixed(5)} ETH</dd>
        </>
      )}
      <dt className="text-gray-500">ENS purchase log</dt>
      <dd className="text-right text-gray-200">{info.ensUpdates ? "on" : "off"}</dd>
      <dt className="text-gray-500">Bloxchain top-ups</dt>
      <dd className="text-right text-gray-200">
        {info.topUp?.enabled ? `below ${Number(formatEther(BigInt(info.topUp.belowWei)))} ETH` : "off"}
      </dd>
      {info.fundingSwap && (
        <>
          <dt className="text-gray-500">Swap on Uniswap</dt>
          <dd className="text-right">
            <a
              className="text-pink-300 hover:text-pink-200"
              href={`https://sepolia.basescan.org/tx/${info.fundingSwap.hash}`}
              target="_blank"
              rel="noreferrer"
            >
              {Number(formatEther(BigInt(info.fundingSwap.ethInWei))).toFixed(6)} ETH →{" "}
              {formatUnits(BigInt(info.fundingSwap.tokenOutUnits), 6)} USDC ↗
            </a>
          </dd>
        </>
      )}
    </dl>
  );
}

function OwnAgentDetails({ agent, info, onChange }: { agent: OwnAgent; info: AgentInfo | null; onChange: () => Promise<void> }) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txs, setTxs] = useState<TxLink[] | null>(null);
  const last = lastPurchaseText(agent.lastPurchase);
  const empty = agent.usdcUnits === "0" && (agent.ethWei === "0" || agent.ethWei === null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(agent.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const withdraw = async () => {
    setBusy(true);
    setError(null);
    setTxs(null);
    try {
      const res = await fetch("/api/agents/me/withdraw", { method: "POST" });
      const data = (await res.json()) as { txs?: TxLink[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setTxs(data.txs ?? []);
      await onChange();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-2 gap-y-1 text-xs">
        <dt className="text-gray-500">Balance</dt>
        <dd className="text-right text-gray-200">{usdc(agent.usdcUnits)} USDC <span className="text-gray-500">(Base Sepolia)</span></dd>
        <dt className="text-gray-500">ETH for swaps</dt>
        <dd className="text-right text-gray-200">{eth(agent.ethWei)} ETH</dd>
        <dt className="text-gray-500">Limit per run</dt>
        <dd className="text-right text-gray-200">{agent.maxPerRun} USDC</dd>
        <dt className="text-gray-500">Address</dt>
        <dd className="text-right font-mono text-gray-400">
          <a href={agent.explorer} target="_blank" rel="noreferrer" className="hover:text-gray-200">{short(agent.address)}</a>
        </dd>
        <dt className="text-gray-500">Owner</dt>
        <dd className="text-right font-mono text-gray-400">{short(agent.owner)} (you)</dd>
        {last && (
          <>
            <dt className="text-gray-500">Last purchase</dt>
            <dd className="text-right text-gray-200">
              {last.link ? <a href={last.link} target="_blank" rel="noreferrer" className="hover:text-white">{last.text} ↗</a> : last.text}
            </dd>
          </>
        )}
      </dl>
      <div className="rounded-lg border border-gray-800 bg-gray-950/50 p-2 space-y-1.5 text-[11px] text-gray-400">
        <div className="font-medium text-gray-200">Fund your agent</div>
        <div className="flex items-center gap-2">
          <code className="flex-1 truncate font-mono text-gray-300">{agent.address}</code>
          <button type="button" onClick={copy} className="rounded-md border border-gray-700 px-2 py-0.5 text-gray-200 hover:bg-gray-800">
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <p>
          Send test USDC on Base Sepolia to this address, for example from the{" "}
          <a href={FAUCET} target="_blank" rel="noreferrer" className="text-blue-300 hover:text-blue-200">Circle faucet ↗</a>{" "}
          (pick Base Sepolia). Services are paid in USDC; the agent pays no gas for that.
        </p>
        <p>Add a little Base Sepolia ETH only if you want it to buy missing USDC on Uniswap before a run.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!confirming ? (
          <button
            type="button"
            disabled={busy || empty}
            onClick={() => setConfirming(true)}
            className="rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"
          >
            Withdraw to my wallet
          </button>
        ) : (
          <>
            <span className="text-xs text-gray-300">Send all USDC and ETH to {short(agent.owner)}?</span>
            <button
              type="button"
              disabled={busy}
              onClick={withdraw}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {busy ? <span className="inline-flex items-center gap-1.5"><Spinner /> Sending…</span> : "Yes, withdraw"}
            </button>
            {!busy && (
              <button type="button" onClick={() => setConfirming(false)} className="text-xs text-gray-400 hover:text-gray-200">
                Cancel
              </button>
            )}
          </>
        )}
        <a href={agent.ensApp} target="_blank" rel="noreferrer" className="text-xs text-emerald-300 hover:text-emerald-200">
          View on ENS ↗
        </a>
      </div>
      {txs && (
        <ul className="text-[11px] text-gray-400 space-y-0.5">
          {txs.length === 0 && <li>Nothing to withdraw.</li>}
          {txs.map((t) => (
            <li key={t.hash}>
              <a href={t.link} target="_blank" rel="noreferrer" className="text-blue-300 hover:text-blue-200">
                {t.asset} sent to your wallet ↗
              </a>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="text-[11px] text-red-300">{error}</p>}
      <p className="text-[11px] text-gray-500">
        Your agent pays for your runs from its own wallet, never more than {agent.maxPerRun} USDC per run. Its name is
        registered to your wallet on ENS{info?.ensUpdates ? ", and it writes each purchase there" : ""}.
      </p>
    </div>
  );
}

type Availability = { state: "idle" | "checking" | "ok" | "bad"; reason?: string };

function CreateAgent({ me, pending, onCreated }: { me: Me; pending: OwnAgent | null; onCreated: () => Promise<void> }) {
  const choices = me.choices ?? ["0.50", "1.00", "2.00"];
  const [open, setOpen] = useState(Boolean(pending));
  const [label, setLabel] = useState(pending?.label ?? "");
  const [limit, setLimit] = useState(choices[1] ?? choices[0]);
  const [availability, setAvailability] = useState<Availability>({ state: "idle" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live availability check, after a short pause in typing.
  useEffect(() => {
    if (!open || !label) {
      setAvailability({ state: "idle" });
      return;
    }
    if (pending && label === pending.label) {
      setAvailability({ state: "ok" });
      return;
    }
    setAvailability({ state: "checking" });
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/agents?label=${encodeURIComponent(label)}`, { cache: "no-store", signal: ctrl.signal });
        const data = (await res.json()) as { available?: boolean; reason?: string };
        setAvailability(data.available ? { state: "ok" } : { state: "bad", reason: data.reason ?? "Not available." });
      } catch (err) {
        if (!ctrl.signal.aborted) setAvailability({ state: "bad", reason: friendlyError(err) });
      }
    }, 350);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [label, open, pending]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label, maxPerRun: limit }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      await onCreated();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3 space-y-2">
        <p className="text-xs text-gray-300">
          Want your own agent? It gets its own name and wallet. You fund it, it pays for your runs, and you can take
          your money back at any time.
        </p>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
        >
          Create your agent
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3 space-y-2 text-xs">
      <div className="font-medium text-gray-100">{pending ? "Finish creating your agent" : "Create your agent"}</div>
      <label className="block space-y-1">
        <span className="text-gray-400">Name</span>
        <div className="flex items-center rounded-lg border border-gray-700 bg-gray-950/60 focus-within:ring-2 focus-within:ring-emerald-600">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20))}
            placeholder="my-lab"
            className="min-w-0 flex-1 bg-transparent px-2 py-1.5 font-mono text-white focus:outline-none"
            disabled={busy}
          />
          <span className="pr-2 font-mono text-gray-500">.{me.namespace}</span>
        </div>
        <span className={availability.state === "ok" ? "text-emerald-300" : availability.state === "bad" ? "text-amber-300" : "text-gray-500"}>
          {availability.state === "checking" && "Checking…"}
          {availability.state === "ok" && "Available."}
          {availability.state === "bad" && availability.reason}
          {availability.state === "idle" && "3 to 20 lowercase letters, digits or hyphens."}
        </span>
      </label>
      <label className="block space-y-1">
        <span className="text-gray-400">Most it may pay for one run</span>
        <select
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
          disabled={busy || Boolean(pending)}
          className="w-full rounded-lg border border-gray-700 bg-gray-950/60 px-2 py-1.5 text-white"
        >
          {choices.map((c) => (
            <option key={c} value={c}>{c} USDC</option>
          ))}
        </select>
      </label>
      <ul className="list-disc pl-4 text-[11px] text-gray-400 space-y-0.5">
        <li>The name is registered to your wallet on ENS, so it is yours.</li>
        <li>Its wallet is new and empty. You fund it with test USDC; it never pays more than this limit per run.</li>
        <li>We keep its key encrypted on our server so it can pay without wallet pop-ups. You can withdraw everything to your wallet at any time.</li>
      </ul>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || availability.state !== "ok"}
          onClick={create}
          className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {busy ? <span className="inline-flex items-center gap-1.5"><Spinner /> Creating… (about a minute)</span> : pending ? "Finish" : "Create"}
        </button>
        {!busy && !pending && (
          <button type="button" onClick={() => setOpen(false)} className="text-gray-400 hover:text-gray-200">Cancel</button>
        )}
      </div>
      {error && <p className="text-[11px] text-red-300">{error}</p>}
    </div>
  );
}
