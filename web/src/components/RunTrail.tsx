"use client";

import React from "react";
import { formatEther } from "viem";
import { Spinner } from "@/components/ui";

/** One step of /api/run, as the server sends it. */
export interface TrailStep {
  title: string;
  detail: string;
  link?: string;
}

/** What /api/agent-info says about the buyer agent and its settings. */
export interface TrailAgent {
  name: string;
  funding?: "auto" | "swap" | "off";
  fundingSwap?: { hash: string } | null;
  ethBalanceWei?: string | null;
  ensUpdates?: boolean;
  topUp?: { enabled: boolean; belowWei: string; account: string | null };
}

type State = "ready" | "active" | "done" | "skipped" | "off" | "waiting" | "warn" | "error";

const PILL: Record<State, { label: string; className: string }> = {
  ready: { label: "ready", className: "border-gray-700 text-gray-300" },
  active: { label: "working", className: "border-blue-800 text-blue-200 bg-blue-950/50" },
  done: { label: "done", className: "border-emerald-800 text-emerald-200 bg-emerald-950/50" },
  skipped: { label: "not needed", className: "border-gray-700 text-gray-400" },
  off: { label: "off", className: "border-gray-800 text-gray-500" },
  waiting: { label: "waiting for owner", className: "border-violet-800 text-violet-200 bg-violet-950/50" },
  warn: { label: "check", className: "border-amber-800 text-amber-200 bg-amber-950/50" },
  error: { label: "failed", className: "border-red-900 text-red-200 bg-red-950/50" },
};

const SERVICE = {
  ens: { label: "ENS", className: "bg-sky-500/15 text-sky-300 border-sky-800" },
  x402: { label: "x402", className: "bg-blue-500/15 text-blue-300 border-blue-800" },
  uniswap: { label: "Uniswap", className: "bg-pink-500/15 text-pink-300 border-pink-800" },
  bloxchain: { label: "Bloxchain", className: "bg-violet-500/15 text-violet-300 border-violet-800" },
};

interface Row {
  by: keyof typeof SERVICE;
  title: string;
  state: State;
  text: string;
  links?: { label: string; href: string; className?: string }[];
  note?: string;
}

const eth = (wei?: string | null) => (wei ? Number(formatEther(BigInt(wei))).toFixed(4) : "?");

/**
 * What happens at each stage of a run, in plain words: before the run what will happen,
 * while it runs what is going on, and afterwards what happened, with the transaction links.
 * Built only from the run's steps and the agent's settings, so it never guesses.
 */
export function RunTrail({
  phase,
  isPaid,
  price,
  serviceName,
  steps,
  agent,
}: {
  phase: "idle" | "running" | "done" | "error";
  isPaid: boolean;
  price?: string;
  serviceName?: string;
  steps: TrailStep[];
  agent: TrailAgent | null;
}) {
  const find = (test: (s: TrailStep) => boolean) => steps.find(test);
  const found = find((s) => s.title === "Found on ENS");
  const checked = find((s) => s.title === "Checked against ENS");
  const refused = find((s) => s.title === "Refused to pay");
  const asked = find((s) => s.title.startsWith("Service asked to be paid"));
  const signed = find((s) => s.title.endsWith("signed the payment"));
  const settled = find((s) => s.title.startsWith("Payment settled"));
  const swap = find((s) => s.title.startsWith("Funded by a Uniswap swap"));
  const noSwap = find((s) => s.title === "No Uniswap swap");
  const ensWrite = find((s) => s.title.includes("recorded the purchase on its ENS name"));
  const topUp = find((s) => s.title.includes("(Bloxchain)"));

  const idle = phase === "idle";
  const running = phase === "running";
  const failed = phase === "error";
  const service = serviceName ?? "the service";
  const funding = agent?.funding ?? "auto";
  const t = agent?.topUp;

  // ENS: discovery and the checks before paying; afterwards the agent's own purchase record.
  const ens: Row = { by: "ens", title: "Find and check the service", state: "ready", text: "" };
  if (idle) {
    ens.text = `Finds ${service} by its ENS name, then checks the running code hash, price, payee and network against its records before paying. Any mismatch: it refuses to pay.`;
    ens.note = agent?.ensUpdates ? `After paying, the agent writes the purchase to its own name, ${agent.name}.` : undefined;
  } else if (running && !found) {
    ens.state = "active";
    ens.text = "Reading the service's ENS records…";
  } else if (refused) {
    ens.state = "error";
    ens.title = "Refused to pay";
    ens.text = refused.detail;
  } else if (checked || found) {
    ens.state = "done";
    ens.text = checked
      ? `Found ${service} on ENS. The running code hash, price, payee and network match its records.`
      : `Found ${service} on ENS.`;
    if (ensWrite?.link) {
      ens.links = [{ label: `Purchase written to ${agent?.name ?? "its ENS name"} by the agent ↗`, href: ensWrite.link, className: "text-sky-300" }];
    } else if (settled && agent?.ensUpdates) {
      ens.note = "The purchase was not written to ENS this time (the agent needs Sepolia ETH for gas).";
      ens.state = "warn";
    } else if (settled) {
      ens.note = "Recording purchases on ENS is turned off.";
    }
  } else if (failed) {
    ens.state = "error";
    ens.text = "The service could not be found on ENS.";
  }

  // x402: the payment itself.
  const pay: Row = { by: "x402", title: "Pay the service", state: "ready", text: "" };
  if (!isPaid) {
    pay.state = "skipped";
    pay.text = "Free service: nothing to pay.";
  } else if (idle) {
    pay.text = `Pays ${price ?? "the price"} in USDC on Base Sepolia. No wallet pop-up, and nothing is charged if the run fails.`;
  } else if (settled) {
    pay.state = "done";
    pay.text = `Paid ${price ?? "in USDC"} and settled on Base Sepolia.`;
    if (settled.link) pay.links = [{ label: "Payment on Basescan ↗", href: settled.link, className: "text-blue-300" }];
  } else if (running) {
    pay.state = "active";
    pay.text = "Asks the price (HTTP 402), signs the payment; the service verifies it, runs, then settles.";
  } else if (failed) {
    pay.state = asked || signed ? "error" : "skipped";
    pay.text = signed
      ? "The payment was signed but not settled, so nothing was charged."
      : refused
        ? "Refused: what the service asked did not match its ENS name. Nothing was signed."
        : asked
        ? "Stopped before paying, so nothing was charged."
        : "Not reached.";
  } else {
    pay.state = "skipped";
    pay.text = "No payment was needed.";
  }

  // Uniswap: buy the payment token before paying, when the agent is short (or always in swap mode).
  const uni: Row = { by: "uniswap", title: "Get the USDC to pay with", state: "ready", text: "" };
  if (funding === "off") {
    uni.state = "off";
    uni.text = "Swaps are off: the agent pays from the USDC it already holds.";
  } else if (!isPaid) {
    uni.state = "skipped";
    uni.text = "Free service: no swap needed.";
  } else if (idle) {
    uni.text = funding === "swap"
      ? "Before paying, buys exactly the price in USDC with ETH on Uniswap v3 (at most 0.0003 ETH)."
      : "If the agent is short of USDC, it first buys exactly the missing amount with ETH on Uniswap v3 (at most 0.0003 ETH).";
  } else if (swap) {
    uni.state = "done";
    uni.text = `Swapped on Uniswap: ${swap.detail}.`;
    if (swap.link) uni.links = [{ label: "Swap on Basescan ↗", href: swap.link, className: "text-pink-300" }];
  } else if (refused) {
    uni.state = "skipped";
    uni.text = "Not reached: the agent refused to pay, so it bought nothing.";
  } else if (noSwap) {
    uni.state = "skipped";
    uni.text = noSwap.detail;
  } else if (running) {
    uni.state = signed ? "skipped" : "active";
    uni.text = signed ? "No swap needed." : "Checking whether the agent holds enough USDC…";
  } else {
    uni.state = failed && asked && !signed ? "error" : "skipped";
    uni.text = failed && asked && !signed ? "The swap step stopped the run (see the error above). Nothing was paid." : "No swap in this run.";
  }
  if (uni.state !== "done" && agent?.fundingSwap) {
    uni.links = [{ label: "This agent's recorded swap ↗", href: `https://sepolia.basescan.org/tx/${agent.fundingSwap.hash}`, className: "text-pink-300/80" }];
  }

  // Bloxchain: when low on ETH, the agent asks the lab's governed account; only the owner can approve.
  const blox: Row = { by: "bloxchain", title: "Ask the lab for more ETH", state: "ready", text: "" };
  const accountLink = t?.account ? { label: "Governed account ↗", href: `https://sepolia.basescan.org/address/${t.account}`, className: "text-violet-300" } : null;
  if (!t?.enabled) {
    blox.state = "off";
    blox.text = "Top-up requests are off. The lab's governed account and its rules are on the Transparency page.";
  } else if (idle || running) {
    blox.state = "ready";
    blox.text = `After paying, if the agent has under ${eth(t.belowWei)} ETH, it asks the lab's governed account for 0.0003 ETH. Its role can only ask; the owner approves.`;
    if (accountLink) blox.links = [accountLink];
  } else if (topUp) {
    blox.state = topUp.title.startsWith("Lab budget is empty") ? "warn" : "waiting";
    blox.text = topUp.detail;
    blox.links = [
      ...(blox.state === "waiting" ? [{ label: "Open approvals →", href: "/approvals", className: "text-violet-200 font-medium" }] : []),
      ...(topUp.link ? [{ label: topUp.title.startsWith("Asked") ? "Request on Basescan ↗" : "Governed account ↗", href: topUp.link, className: "text-violet-300" }] : []),
    ];
  } else {
    blox.state = "skipped";
    blox.text = `Not needed: the agent holds ${eth(agent?.ethBalanceWei)} ETH, above the ${eth(t.belowWei)} ETH threshold.`;
    if (accountLink) blox.links = [accountLink];
  }

  const rows = [ens, uni, pay, blox];
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">
          {idle ? "How this run works" : running ? "Running…" : "What happened"}
        </h2>
        <a href="/transparency" className="text-[11px] text-blue-300 hover:underline">
          Check it on chain →
        </a>
      </div>
      <ol className="space-y-2.5">
        {rows.map((row) => (
          <li key={row.by} className={`rounded-lg border border-gray-800 p-2.5 ${row.state === "off" ? "opacity-60" : ""}`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${SERVICE[row.by].className}`}>
                  {SERVICE[row.by].label}
                </span>
                <span className="truncate text-xs font-medium text-gray-100">{row.title}</span>
              </div>
              <span className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] ${PILL[row.state].className}`}>
                {row.state === "active" && <Spinner className="h-2.5 w-2.5" />}
                {PILL[row.state].label}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-gray-400">{row.text}</p>
            {row.note && <p className="mt-1 text-[11px] leading-relaxed text-gray-500">{row.note}</p>}
            {row.links && row.links.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
                {row.links.map((l) => (
                  <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className={`hover:underline ${l.className ?? "text-blue-300"}`}>
                    {l.label}
                  </a>
                ))}
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
