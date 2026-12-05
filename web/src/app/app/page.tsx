"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "wagmi";
import { AgentChat, type AgentAction } from "@/components/AgentChat";
import { BuyerAgentCard } from "@/components/BuyerAgentCard";
import { DoseResponseView } from "@/components/DoseResponseView";
import { TxExplainView } from "@/components/TxExplainView";
import { GcmsResultsView } from "@/components/GcmsResultsView";
import { Markdown } from "@/components/Markdown";
import { PrivateAnalysis } from "@/components/PrivateAnalysis";
import { RunTrail } from "@/components/RunTrail";
import { TrustChecklist, type TrustView } from "@/components/TrustChecklist";
import { CATEGORIES, categoryLabel, categoryOf } from "@/lib/catalog";
import { WalletBar, type Session } from "@/components/WalletBar";
import { MarketServices } from "@/components/MarketServices";
import {
  Card,
  Pill,
  Spinner,
  Stepper,
  Timeline,
  friendlyError,
  short,
  type StepState,
} from "@/components/ui";
import { isDoseResponse } from "@/types/doseresponse";
import { isTxExplain, TX_CHAINS, TX_EXAMPLES, TX_HASH_PATTERN } from "@/types/txexplain";
import type { GcmsApiResponse } from "@/types/gcms";

/** What a service takes, for the file picker and its wording. */
const MZML_UPLOAD = {
  pattern: /\.mzml(\.gz)?$/i,
  accept: ".mzml,.mzML,.gz",
  hint: ".mzML · .mzML.gz",
  rule: "(.mzML or .mzML.gz)",
  rejected: "Only .mzML and .mzML.gz files are accepted.",
};
const TABLE_UPLOAD = {
  pattern: /\.(csv|tsv|txt|tab|xlsx|xlsm)$/i,
  accept: ".csv,.tsv,.txt,.tab,.xlsx,.xlsm",
  hint: ".csv · .tsv · .xlsx",
  rule: "(a CSV, TSV or Excel table)",
  rejected: "Only CSV, TSV and Excel (.xlsx) files are accepted.",
};

interface ServiceEntry {
  name: string;
  label: string;
  onEns: boolean;
  records: Record<string, string | null>;
  manifest: {
    title?: string;
    code_sha256?: string;
    kind?: string;
    /** mode "text": no files; the service takes {"input": {...}} (explain-tx: tx_hash, chain). */
    input?: { mode?: string; min_files: number; max_files: number };
  } | null;
  trackRecord: { runs: number; last_run_at: string | null } | null;
  codeMatchesEns: boolean | null;
  address: string | null;
  price: string | null;
  payment: { chain: number; token: `0x${string}`; symbol: string; decimals: number } | null;
  payeeMismatch: boolean;
}

interface ServicesResponse {
  parent: string;
  chain: string;
  source: "ens" | "api";
  demoOnly: boolean;
  privateAnalysesAvailable?: boolean;
  chatAvailable?: boolean;
  standardChatAvailable?: boolean;
  deepChatAvailable?: boolean;
  aiReportsAvailable?: boolean;
  reportModels?: { mode: ReportMode; model: string }[];
  /** Hosted: upload files to private Blob storage first (Vercel caps request bodies). */
  blobUploads?: boolean;
  uploadEnvironment?: string;
  services: ServiceEntry[];
  error?: string;
}

interface Report {
  id: string;
  service: string;
  created_at: string;
  code_sha256: string;
  inputs: { name: string; sha256: string; bytes: number }[];
  result_sha256: string;
  result_url: string;
  payment: { tx: string; from: string; amount: string; symbol: string; network?: string; protocol?: string } | null;
  user?: string | null;
  params?: { goal?: string };
}

interface AgentInfo {
  enabled: boolean;
  name: string;
  address?: string;
  nameVerified?: boolean;
  balance?: string | null;
  symbol?: string;
  network?: string;
  maxPerRun?: string;
  /** AGENT_FUNDING: when the agent buys the payment token on Uniswap before paying. */
  funding?: "auto" | "swap" | "off";
  /** The recorded Uniswap funding swap (UNISWAP_SWAP_TX), verified on chain. */
  fundingSwap?: { hash: string; ethInWei: string; tokenOutUnits: string; block: string } | null;
  /** Base Sepolia ETH for gas and swaps. */
  ethBalanceWei?: string | null;
  /** AGENT_ENS_UPDATES=1: the agent writes each settled purchase to its own ENS name. */
  ensUpdates?: boolean;
  /** AGENT_TOPUP=bloxchain: when low on ETH, the agent asks the lab's governed account. */
  topUp?: { enabled: boolean; belowWei: string; account: string | null };
}

interface RunStep {
  title: string;
  detail: string;
  link?: string;
}

type ReportMode = "standard" | "deep";

interface AiReport {
  markdown: string;
  model: string;
  mode?: ReportMode;
  sha256: string;
}

const MODE_LABEL: Record<ReportMode, string> = { standard: "Standard", deep: "Deep reasoning" };

type Phase = "idle" | "running" | "done" | "error";
type AiPhase = "idle" | "writing" | "done" | "error";
type Tab = "ai" | "data" | "receipt";

const explorerTx = (tx: string, network?: string) =>
  network === "eip155:84532" ? `https://sepolia.basescan.org/tx/${tx}` : `https://sepolia.etherscan.io/tx/${tx}`;
const fileRule = (min: number, max: number) => (min === max ? `${min} file` : `${min}–${max} files`);
const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;

export default function HomePage() {
  // Directory of services (from ENS)
  const [directory, setDirectory] = useState<ServicesResponse | null>(null);
  const [loadingServices, setLoadingServices] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [showPrivate, setShowPrivate] = useState(false);

  // Order
  const [files, setFiles] = useState<File[]>([]);
  const [goal, setGoal] = useState("");
  // Text-input services (explain-tx).
  const [txHash, setTxHash] = useState("");
  const [txChain, setTxChain] = useState("");
  const [reportMode, setReportMode] = useState<ReportMode>("standard");
  const [noiseThreshold, setNoiseThreshold] = useState("2.5");
  const [dragging, setDragging] = useState(false);

  // Run state
  const [phase, setPhase] = useState<Phase>("idle");
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [runSteps, setRunSteps] = useState<RunStep[]>([]);
  /** The buyer agent's four checks before paying (lib/trust.ts), from /api/run. */
  const [trust, setTrust] = useState<TrustView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [result, setResult] = useState<GcmsApiResponse | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [aiPhase, setAiPhase] = useState<AiPhase>("idle");
  const [aiReport, setAiReport] = useState<AiReport | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("ai");
  // The buyer agent that pays services with x402, and the user's past runs.
  const [agentInfo, setAgentInfo] = useState<AgentInfo | null>(null);
  const [history, setHistory] = useState<Report[] | null>(null);

  // Set when the agent picked the service (shown on the card).
  const [agentPick, setAgentPick] = useState<string | null>(null);
  // Category filter for the service list (lib/catalog.ts); null shows all.
  const [category, setCategory] = useState<string | null>(null);

  // Wallet
  const [session, setSession] = useState<Session | null>(null);
  const { address } = useConnection();
  const resultsRef = useRef<HTMLElement>(null);

  const loadServices = useCallback(async () => {
    setLoadingServices(true);
    try {
      const res = await fetch("/api/services", { cache: "no-store" });
      const data = (await res.json()) as ServicesResponse;
      setDirectory(data);
      setSelected((prev) => prev ?? data.services?.[0]?.name ?? null);
    } catch (err) {
      setDirectory({ parent: "", chain: "", source: "api", demoOnly: false, services: [], error: friendlyError(err) });
    } finally {
      setLoadingServices(false);
    }
  }, []);

  const loadAgent = useCallback(async () => {
    try {
      setAgentInfo((await (await fetch("/api/agent-info", { cache: "no-store" })).json()) as AgentInfo);
    } catch {
      setAgentInfo(null);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/my-reports", { cache: "no-store" });
      setHistory(res.ok ? ((await res.json()).reports as Report[]) : null);
    } catch {
      setHistory(null);
    }
  }, []);

  useEffect(() => {
    void loadServices();
    void loadAgent();
  }, [loadServices, loadAgent]);

  const service = useMemo(
    () => directory?.services.find((s) => s.name === selected) ?? null,
    [directory, selected],
  );
  const upload = service?.manifest?.kind === "doseresponse" ? TABLE_UPLOAD : MZML_UPLOAD;
  const minFiles = service?.manifest?.input?.min_files ?? 1;
  const maxFiles = service?.manifest?.input?.max_files ?? 10;
  const fileCountOk = files.length >= minFiles && files.length <= maxFiles;
  const textInput = service?.manifest?.input?.mode === "text";
  const txOk = TX_HASH_PATTERN.test(txHash.trim());
  /** The service has what it needs: its files, or for a text service a valid hash. */
  const inputOk = textInput ? txOk : fileCountOk;
  const demoOnly = directory?.demoOnly === true;
  const privateAnalysesAvailable = directory?.privateAnalysesAvailable === true;
  const hostedAiAvailable = Boolean(directory?.chatAvailable || directory?.aiReportsAvailable);
  const isPaid = Boolean(service?.price && service?.payment);
  const reportModels = useMemo(() => directory?.reportModels ?? [], [directory]);
  const otherMode = reportModels.find((m) => m.mode !== (aiReport?.mode ?? reportMode));

  useEffect(() => {
    if (reportModels.length && !reportModels.some((m) => m.mode === reportMode)) setReportMode(reportModels[0].mode);
  }, [reportModels, reportMode]);
  const signedIn = Boolean(session && address && session.address === address.toLowerCase());
  const busy = phase === "running";
  const agentReady = !isPaid || Boolean(agentInfo?.enabled);

  useEffect(() => {
    if (signedIn) void loadHistory();
    else setHistory(null);
  }, [signedIn, loadHistory]);

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const incoming = Array.from(list).filter((f) => upload.pattern.test(f.name));
    if (incoming.length < list.length) setError(upload.rejected);
    else setError(null);
    setFiles((prev) => {
      const names = new Set(prev.map((f) => f.name));
      return [...prev, ...incoming.filter((f) => !names.has(f.name))];
    });
  };

  const resetRun = () => {
    setPhase("idle");
    setRunSteps([]);
    setTrust(null);
    setError(null);
    setReport(null);
    setResult(null);
    setElapsedMs(null);
    setAiPhase("idle");
    setAiReport(null);
    setAiError(null);
  };

  const newAnalysis = () => {
    resetRun();
    setFiles([]);
    setTxHash("");
    setGoal("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  /** The agent chose a service: select it and fill in the question. */
  const applyAgentAction = useCallback((action: AgentAction) => {
    if (phase === "done") resetRun();
    setSelected(action.service);
    setAgentPick(action.service);
    setCategory(null);
    if (action.goal) setGoal(action.goal);
    if (action.noise_threshold_percent !== null) setNoiseThreshold(String(action.noise_threshold_percent));
    // explain-tx: the agent read the hash (and maybe the chain) from the request.
    const hash = action.input?.tx_hash ?? action.goal?.match(/0x[0-9a-fA-F]{64}/)?.[0];
    if (hash) setTxHash(hash);
    if (action.input?.chain) {
      const chain = action.input.chain.toLowerCase().replace(/\s+/g, "-");
      setTxChain(TX_CHAINS.some((c) => c.key === chain) ? chain : "");
    }
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  /** Ask for the AI-written report of a finished run. */
  const writeAiReport = async (reportId: string, mode: ReportMode = reportMode) => {
    setAiPhase("writing");
    setAiError(null);
    try {
      const res = await fetch(`/api/ai-report?id=${reportId}&mode=${mode}`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || data.error || `AI report failed (${res.status})`);
      setAiReport(data as AiReport);
      setAiPhase("done");
    } catch (err) {
      setAiError(friendlyError(err));
      setAiPhase("error");
    }
  };

  const handleRun = async () => {
    if (!service?.manifest || busy || (!demoOnly && (!signedIn || !inputOk || !agentReady))) return;
    resetRun();
    const started = performance.now();
    try {
      setPhase("running");
      const noise = Number.parseFloat(noiseThreshold);
      let body: BodyInit | undefined;
      let headers: HeadersInit | undefined;
      if (!demoOnly && textInput) {
        // No files: the service reads the chain itself.
        body = JSON.stringify({
          input: { tx_hash: txHash.trim(), ...(txChain ? { chain: txChain } : {}) },
          goal: goal.trim() || null,
        });
        headers = { "content-type": "application/json" };
      } else if (!demoOnly && directory?.blobUploads && session) {
        // Hosted: put each file in the user's private upload folder, then run on those.
        const { uploadPresigned } = await import("@vercel/blob/client");
        const uploads: string[] = [];
        for (const [i, file] of files.entries()) {
          const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
          const name = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-180);
          const pathname = `invoka-uploads/${directory.uploadEnvironment ?? "preview"}/${session.address}/${id}/${name}`;
          await uploadPresigned(pathname, file, {
            access: "private",
            handleUploadUrl: "/api/uploads",
            contentType: "application/octet-stream",
            multipart: file.size > 8 * 1024 * 1024,
            onUploadProgress: ({ percentage }) =>
              setUploadProgress(`Uploading ${files.length > 1 ? `file ${i + 1} of ${files.length}` : "your file"}… ${Math.round(percentage)}%`),
          });
          uploads.push(pathname);
        }
        setUploadProgress(null);
        body = JSON.stringify({
          uploads,
          goal: goal.trim() || null,
          noise_threshold_percent: Number.isFinite(noise) ? noise : 2.5,
        });
        headers = { "content-type": "application/json" };
      } else if (!demoOnly) {
        const form = new FormData();
        if (goal.trim()) form.append("goal", goal.trim());
        for (const file of files) form.append("files", file);
        form.append("noise_threshold_percent", Number.isFinite(noise) ? String(noise) : "2.5");
        body = form;
      }

      const res = await fetch(`/api/run?name=${encodeURIComponent(service.name)}`, { method: "POST", body, headers });
      const data = await res.json();
      setRunSteps((data.steps as RunStep[]) ?? []);
      setTrust((data.trust as TrustView | undefined) ?? null);
      if (!res.ok) throw new Error(data.detail || data.error || `Request failed (${res.status})`);
      setReport(data.report as Report);
      setResult(data.result as GcmsApiResponse);
      setElapsedMs(Math.round(performance.now() - started));
      setPhase("done");
      setTab(demoOnly ? "data" : "ai");
      void loadServices();
      if (!demoOnly) {
        void loadAgent();
        // An RPC node can answer from a block before the settlement: read the balance again.
        setTimeout(() => void loadAgent(), 5000);
        void loadHistory();
        void writeAiReport((data.report as Report).id);
      }
      setTimeout(() => resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
    } catch (err) {
      setUploadProgress(null);
      setError(friendlyError(err));
      setPhase("error");
    }
  };

  // ---------- derived UI state ----------
  const steps = demoOnly ? [
    { label: "Choose a service", done: Boolean(service?.manifest) },
    { label: "Run sample", done: phase === "done" },
    { label: "Review report", done: Boolean(report) },
  ] : [
    { label: "Sign in", done: signedIn },
    { label: "Choose service & data", done: Boolean(service && inputOk) || phase === "done" },
    { label: "Pay & run", done: phase === "done" },
    { label: "Report", done: aiPhase === "done" },
  ];

  const payStep = runSteps.find((st) => st.title.startsWith("Payment settled"));
  // Set when the agent first bought the payment token on Uniswap (lib/swap.ts).
  const fundStep = runSteps.find((st) => st.title.startsWith("Funded by a Uniswap swap"));
  const paymentState: StepState = !isPaid
    ? "skipped"
    : payStep
      ? "done"
      : phase === "running"
        ? "active"
        : phase === "error"
          ? "error"
          : "todo";
  const analysisState: StepState =
    phase === "running" ? "active" : phase === "done" ? "done" : phase === "error" && paymentState !== "error" ? "error" : "todo";
  const aiState: StepState =
    aiPhase === "writing" ? "active" : aiPhase === "done" ? "done" : aiPhase === "error" ? "error" : "todo";

  const buttonLabel = busy
    ? uploadProgress ?? (isPaid && !demoOnly
      ? "Agent is paying and running…"
      : "Running analysis…")
    : demoOnly
      ? "Run demo sample"
      : !signedIn
      ? "Sign in to continue"
      : !service
        ? "Choose a service"
        : !inputOk
          ? textInput ? "Paste a transaction hash" : `Add ${fileRule(minFiles, maxFiles)}`
          : !agentReady
            ? "Buyer agent not configured"
            : isPaid
              ? `Run · agent pays ${service.price}`
              : "Run analysis";

  /** Open one of the user's past analyses. */
  const openPast = async (id: string) => {
    resetRun();
    try {
      const res = await fetch(`/api/my-reports?id=${id}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Could not load ${id}`);
      setReport(data.report as Report);
      setResult(data.result as GcmsApiResponse);
      setGoal(data.report?.params?.goal ?? "");
      setPhase("done");
      setTab("ai");
      if (data.ai) {
        setAiReport(data.ai as AiReport);
        setAiPhase("done");
      }
      setTimeout(() => resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
    } catch (err) {
      setError(friendlyError(err));
      setPhase("error");
    }
  };

  return (
    <div className="min-h-screen">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-gray-800/80 bg-gray-950/85 backdrop-blur">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-blue-500 to-emerald-400 flex items-center justify-center font-bold text-gray-950">
              i
            </div>
            <div>
              <div className="text-base font-bold text-white leading-tight">Invoka</div>
              <div className="text-[11px] text-gray-400 leading-tight">Analyses on demand</div>
            </div>
          </a>
          <div className="flex flex-wrap items-center justify-end gap-3">
            {!demoOnly && (
              <a href="/market" className="text-xs text-gray-300 hover:text-white">
                Market
              </a>
            )}
            <a href="/transparency" className="text-xs text-gray-300 hover:text-white">
              Transparency
            </a>
            <a href="/approvals" className="text-xs text-gray-300 hover:text-white">
              Approvals
            </a>
            {directory && !directory.error && (!demoOnly || hostedAiAvailable || privateAnalysesAvailable) && (
              <WalletBar onSession={setSession} />
            )}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-6 space-y-6">
        <div id="sample-workspace" className="space-y-6">
        {demoOnly && (
          <a className="inline-block text-sm text-blue-300 hover:underline" href="/transparency">
            See how the agent works on chain
          </a>
        )}
        <Stepper steps={steps} />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          {/* Left: services + data */}
          <div className="lg:col-span-2 space-y-6">
            {directory && !directory.error && ((!demoOnly || directory.chatAvailable) ? <AgentChat
              signedIn={signedIn}
              demoOnly={demoOnly}
              standardAvailable={directory.standardChatAvailable ?? true}
              deepAvailable={directory.deepChatAvailable}
              files={files}
              selected={selected}
              reportId={report?.id ?? null}
              onAction={applyAgentAction}
            /> : (
              <Card className="p-5 space-y-1">
                <h2 className="text-base font-semibold text-white">Ask the agent</h2>
                <p className="text-sm text-gray-400">Hosted chat is waiting for an AI provider configuration.</p>
              </Card>
            ))}

            <Card className="p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-white">Service</h2>
                  <p className="text-xs text-gray-500">Chosen by the agent, or pick one yourself.</p>
                  {directory && !directory.error && (
                    <p className="text-xs text-gray-400 mt-0.5">
                      Found under <span className="font-mono text-gray-300">{directory.parent}</span> on{" "}
                      {directory.chain}{" "}
                      {directory.source === "ens" ? (
                        <Pill tone="good">read from ENS</Pill>
                      ) : (
                        <Pill tone="warn">draft ENS records</Pill>
                      )}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={loadServices}
                  className="text-xs text-gray-400 hover:text-white flex items-center gap-1.5"
                >
                  {loadingServices && <Spinner className="h-3 w-3" />} Refresh
                </button>
              </div>

              {directory?.error && <p className="text-sm text-red-300">{directory.error}</p>}
              {loadingServices && !directory && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-36 rounded-xl bg-gray-800/40 animate-pulse" />
                  ))}
                </div>
              )}
              {!loadingServices && directory && directory.services.length === 0 && !directory.error && (
                <p className="text-sm text-gray-400">
                  No services found. Start the API or publish the records with <code>pnpm publish-records</code>.
                </p>
              )}

              {directory && directory.services.length > 0 && (
                <div className="flex flex-wrap gap-2" role="group" aria-label="Analysis categories">
                  {[null, ...CATEGORIES].map((c) => {
                    const id = c?.id ?? null;
                    const count = c ? directory.services.filter((s) => categoryOf(s.label)?.id === c.id).length : directory.services.length;
                    const soon = c?.status === "soon";
                    const on = category === id;
                    return (
                      <button
                        key={id ?? "all"}
                        type="button"
                        disabled={soon}
                        onClick={() => setCategory(id)}
                        className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                          on
                            ? "border-blue-500 bg-blue-950/40 text-blue-100"
                            : soon
                              ? "border-gray-800 text-gray-500 cursor-not-allowed"
                              : "border-gray-700 text-gray-300 hover:border-gray-500"
                        }`}
                      >
                        {c ? categoryLabel(c) : "All"}{" "}
                        <span className="text-gray-500">{soon ? "· soon" : `· ${count}`}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {directory?.services.filter((s) => !category || categoryOf(s.label)?.id === category).map((s) => {
                  const active = s.name === selected;
                  return (
                    <button
                      key={s.name}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSelected(s.name);
                        setAgentPick(null);
                        setError(null);
                      }}
                      className={`relative text-left rounded-xl border p-4 transition-all disabled:opacity-60 ${
                        active
                          ? "border-blue-500 bg-blue-950/30 ring-1 ring-blue-500/40"
                          : "border-gray-800 bg-gray-950/40 hover:border-gray-600"
                      }`}
                    >
                      {active && (
                        <span className="absolute top-3 right-3 h-5 w-5 rounded-full bg-blue-600 text-white text-[11px] flex items-center justify-center">
                          ✓
                        </span>
                      )}
                      {categoryOf(s.label) && (
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                          {categoryLabel(categoryOf(s.label)!)}
                        </div>
                      )}
                      <div className="text-sm font-semibold text-white pr-6">
                        {s.manifest?.title ?? s.label}
                      </div>
                      <div className="font-mono text-[11px] text-blue-300 break-all mt-0.5">{s.name}</div>
                      <p className="text-xs text-gray-400 mt-2 line-clamp-3">{s.records.description}</p>
                      <div className="flex items-center justify-between mt-3">
                        <span className="text-sm font-semibold text-white">{s.price ?? "Free"}</span>
                        <span className="text-[11px] text-gray-500">
                          {fileRule(s.manifest?.input?.min_files ?? 1, s.manifest?.input?.max_files ?? 1)}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 mt-2">
                        {agentPick === s.name && <Pill tone="accent">agent’s pick</Pill>}
                        <Pill tone={s.trackRecord && s.trackRecord.runs > 0 ? "good" : "neutral"}>
                          {s.trackRecord ? `${s.trackRecord.runs} past run${s.trackRecord.runs === 1 ? "" : "s"}` : "no history"}
                        </Pill>
                        {!s.onEns && <Pill tone="bad">not on ENS yet</Pill>}
                        {s.codeMatchesEns !== null && (
                          <Pill tone={s.codeMatchesEns ? "good" : "bad"}>
                            {s.codeMatchesEns ? "code verified" : "code changed"}
                          </Pill>
                        )}
                        {s.payeeMismatch && <Pill tone="bad">payee mismatch</Pill>}
                      </div>
                    </button>
                  );
                })}
              </div>

              {service && (
                <details className="group rounded-xl border border-gray-800 bg-gray-950/40">
                  <summary className="cursor-pointer list-none px-4 py-2.5 text-xs text-gray-400 hover:text-gray-200 flex items-center justify-between">
                    <span>
                      What ENS says about <span className="font-mono text-gray-300">{service.name}</span>
                    </span>
                    <span className="group-open:rotate-180 transition-transform">▾</span>
                  </summary>
                  <table className="w-full text-xs">
                    <tbody>
                      {service.address && (
                        <tr className="border-t border-gray-800 align-top">
                          <td className="px-4 py-2 font-mono text-gray-500 whitespace-nowrap">addr</td>
                          <td className="px-4 py-2 font-mono text-gray-200 break-all">{service.address}</td>
                        </tr>
                      )}
                      {Object.entries(service.records)
                        .filter(([, v]) => v)
                        .map(([key, value]) => (
                          <tr key={key} className="border-t border-gray-800 align-top">
                            <td className="px-4 py-2 font-mono text-gray-500 whitespace-nowrap">{key}</td>
                            <td className="px-4 py-2 font-mono text-gray-200 break-all">{value}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </details>
              )}
            </Card>

            {directory && !directory.error && (demoOnly ? (
              <Card className="p-5 space-y-2">
                <h2 className="text-base font-semibold text-white">Bundled synthetic GC-MS sample</h2>
                <p className="text-sm text-gray-400">
                  Run the sample to view the chromatogram, integrated peaks and report hashes.
                </p>
              </Card>
            ) : <Card className="p-5 space-y-4">
              <div>
                <h2 className="text-base font-semibold text-white">Your data and question</h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  {!service
                    ? "Choose a service first."
                    : textInput
                      ? `${service.manifest?.title ?? service.label} needs a transaction hash. No files.`
                      : `${service.manifest?.title ?? service.label} needs ${fileRule(minFiles, maxFiles)} ${upload.rule}.`}
                </p>
              </div>

              {textInput ? (
                <div className="space-y-3">
                  <div>
                    <label htmlFor="tx-hash" className="block text-xs font-medium text-gray-300 mb-1">
                      Transaction hash
                    </label>
                    <input
                      id="tx-hash"
                      value={txHash}
                      disabled={busy}
                      onChange={(e) => setTxHash(e.target.value)}
                      placeholder="0x… (64 hex characters)"
                      spellCheck={false}
                      className="w-full px-3 py-2 font-mono text-xs bg-gray-950/60 border border-gray-700 rounded-lg text-white placeholder:text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    {txHash.trim() && !txOk && (
                      <p className="mt-1 text-xs text-amber-300">A transaction hash is 0x followed by 64 hex characters.</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <label htmlFor="tx-chain" className="text-gray-400">Chain</label>
                    <select
                      id="tx-chain"
                      value={txChain}
                      disabled={busy}
                      onChange={(e) => setTxChain(e.target.value)}
                      className="rounded-lg border border-gray-700 bg-gray-950/60 px-2 py-1 text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      {TX_CHAINS.map((c) => (
                        <option key={c.key} value={c.key}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500 mb-1.5">Try one of our own agent&apos;s transactions:</p>
                    <div className="flex flex-wrap gap-2">
                      {TX_EXAMPLES.map((ex) => (
                        <button
                          key={ex.hash}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setTxHash(ex.hash);
                            setTxChain(ex.chain);
                          }}
                          className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                            txHash.trim().toLowerCase() === ex.hash
                              ? "border-blue-500 bg-blue-950/50 text-blue-100"
                              : "border-gray-700 text-gray-300 hover:border-gray-500"
                          }`}
                        >
                          {ex.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (<>
              <label
                htmlFor="mzml-input"
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  addFiles(e.dataTransfer.files);
                }}
                className={`flex flex-col items-center justify-center w-full rounded-xl border-2 border-dashed p-6 text-center cursor-pointer transition-colors ${
                  dragging ? "border-blue-500 bg-blue-950/30" : "border-gray-700 hover:border-gray-500 bg-gray-950/40"
                }`}
              >
                <span className="text-2xl" aria-hidden>⇪</span>
                <span className="text-sm font-medium text-gray-200 mt-1">Drop files here or click to browse</span>
                <span className="text-xs text-gray-500 mt-0.5">{upload.hint}</span>
                <input
                  id="mzml-input"
                  type="file"
                  accept={upload.accept}
                  multiple
                  onChange={(e) => {
                    addFiles(e.target.files);
                    e.target.value = "";
                  }}
                  className="hidden"
                />
              </label>

              {files.length > 0 && (
                <ul className="space-y-1.5">
                  {files.map((f) => (
                    <li
                      key={f.name}
                      className="flex items-center justify-between gap-3 rounded-lg border border-gray-800 bg-gray-950/50 px-3 py-2 text-xs"
                    >
                      <span className="truncate text-gray-200">{f.name}</span>
                      <span className="flex items-center gap-3 shrink-0">
                        <span className="text-gray-500">{mb(f.size)}</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setFiles((prev) => prev.filter((x) => x.name !== f.name))}
                          className="text-gray-500 hover:text-red-400"
                          aria-label={`Remove ${f.name}`}
                        >
                          ✕
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {service && files.length > 0 && !fileCountOk && (
                <p className="text-xs text-amber-300">
                  This service takes {fileRule(minFiles, maxFiles)}; you added {files.length}.
                </p>
              )}
              </>)}

              <div>
                <label htmlFor="goal" className="block text-xs font-medium text-gray-300 mb-1">
                  What do you want to learn? <span className="text-gray-500">(the AI report answers this)</span>
                </label>
                <textarea
                  id="goal"
                  rows={2}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder={textInput ? "e.g. Did the agent pay the right service, and what did it cost?" : "e.g. Which compounds dominate this leaf extract?"}
                  className="w-full px-3 py-2 text-sm bg-gray-950/60 border border-gray-700 rounded-lg text-white placeholder:text-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                {reportModels.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <label htmlFor="report-mode" className="text-gray-400">AI report model</label>
                    <select
                      id="report-mode"
                      value={reportMode}
                      disabled={busy || aiPhase === "writing"}
                      onChange={(e) => setReportMode(e.target.value as ReportMode)}
                      className="rounded-lg border border-gray-700 bg-gray-950/60 px-2 py-1 text-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                    >
                      {reportModels.map((m) => (
                        <option key={m.mode} value={m.mode}>
                          {MODE_LABEL[m.mode]} · {m.model}
                        </option>
                      ))}
                    </select>
                    {reportMode === "deep" && <span className="text-gray-500">thinks longer; slower but more careful</span>}
                  </div>
                )}
              </div>

              {service?.manifest?.kind !== "txexplain" && <details className="text-xs">
                <summary className="cursor-pointer text-gray-400 hover:text-gray-200">Advanced settings</summary>
                <div className="mt-3 max-w-xs">
                  <label htmlFor="noise-threshold" className="block text-gray-300 mb-1">
                    Noise threshold (% of max TIC)
                  </label>
                  <input
                    id="noise-threshold"
                    type="number"
                    step="0.1"
                    min="0"
                    max="100"
                    value={noiseThreshold}
                    onChange={(e) => setNoiseThreshold(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-gray-950/60 border border-gray-700 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <p className="text-gray-500 mt-1">Peaks below this share of the largest signal are ignored.</p>
                </div>
              </details>}
            </Card>)}
            {!demoOnly && (
              <MarketServices
                signedIn={signedIn}
                onPaid={() => {
                  void loadAgent();
                  setTimeout(() => void loadAgent(), 5000);
                }}
              />
            )}
          </div>

          {/* Right: order summary */}
          <aside className="lg:sticky lg:top-20 space-y-4">
            {/* The buyer agent that pays services */}
            <BuyerAgentCard info={agentInfo} signedIn={signedIn} onChange={loadAgent} />

            <Card className="p-5 space-y-4">
              <h2 className="text-base font-semibold text-white">Summary</h2>
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-gray-400">Service</dt>
                  <dd className="text-right text-gray-100">{service?.manifest?.title ?? service?.label ?? "—"}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-gray-400">{textInput ? "Transaction" : "Files"}</dt>
                  <dd className={inputOk ? "text-gray-100" : "text-amber-300"}>
                    {demoOnly
                      ? "Bundled sample"
                      : textInput
                        ? txOk ? <span className="font-mono text-[11px]">{short(txHash.trim())}</span> : "none yet"
                        : `${files.length} / ${fileRule(minFiles, maxFiles)}`}
                  </dd>
                </div>
                {!demoOnly && <div className="flex justify-between gap-3">
                  <dt className="text-gray-400">Paid by</dt>
                  <dd className="text-right font-mono text-[11px] text-emerald-300 break-all">
                    {isPaid ? agentInfo?.name ?? "—" : "—"}
                  </dd>
                </div>}
                {!demoOnly && <div className="flex justify-between gap-3">
                  <dt className="text-gray-400">Pay to</dt>
                  <dd className="text-right font-mono text-[11px] text-blue-300 break-all">{service?.name ?? "—"}</dd>
                </div>}
                <div className="flex justify-between gap-3 border-t border-gray-800 pt-2">
                  <dt className="text-gray-300 font-medium">Total</dt>
                  <dd className="text-white font-semibold">{service ? service.price ?? "Free" : "—"}</dd>
                </div>
              </dl>

              <button
                type="button"
                onClick={handleRun}
                disabled={busy || !service?.manifest || (!demoOnly && (!signedIn || !inputOk || !agentReady || service.payeeMismatch))}
                className="w-full py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:bg-gray-800 disabled:text-gray-500 disabled:cursor-not-allowed text-white font-semibold text-sm transition-colors flex items-center justify-center gap-2"
              >
                {busy && <Spinner />} {buttonLabel}
              </button>

              {directory && !demoOnly && !signedIn && (
                <p className="text-xs text-gray-400">
                  Use <span className="text-gray-200">Connect wallet</span> and <span className="text-gray-200">Sign in</span>{" "}
                  at the top right. Signing in is free.
                </p>
              )}
              {isPaid && signedIn && phase === "idle" && (
                <p className="text-xs text-gray-500">
                  Your agent pays {service?.price} with x402 to the address on this ENS name, after checking the price,
                  token and chain against the name&apos;s records. If it is short of that token, it first buys exactly
                  the missing amount on Uniswap with test ETH (at most 0.0003 ETH). No wallet pop-up; nothing is
                  charged if the run fails.
                </p>
              )}

              {!demoOnly && phase !== "idle" && (
                <div className="border-t border-gray-800 pt-4">
                  <Timeline
                    items={[
                      {
                        title: isPaid ? "Agent pays with x402" : "Payment (free service)",
                        state: paymentState,
                        detail:
                          phase === "running" && isPaid
                            ? `${agentInfo?.name ?? "The agent"} reads ENS, tops up on Uniswap if needed, signs the payment, the service verifies it…`
                            : payStep?.link ? (
                                <a className="text-blue-400 hover:text-blue-300" href={payStep.link} target="_blank" rel="noreferrer">
                                  {payStep.detail} ↗
                                </a>
                              ) : trust && !trust.ok ? "Refused to pay: a check below failed, so nothing was signed." : undefined,
                      },
                      {
                        title: "Analysis",
                        state: analysisState,
                        detail:
                          phase === "running"
                            ? "The service is processing your files…"
                            : elapsedMs !== null
                              ? `Done in ${(elapsedMs / 1000).toFixed(1)}s`
                              : undefined,
                      },
                      {
                        title: "AI report",
                        state: aiState,
                        detail: aiPhase === "writing" ? "Writing your report…" : aiPhase === "error" ? aiError : undefined,
                      },
                    ]}
                  />
                </div>
              )}

              {!demoOnly && isPaid && (trust || phase === "running") && (
                <TrustChecklist trust={trust} pending={phase === "running"} />
              )}

              {error && !(trust && !trust.ok) && (
                <div className="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-200">
                  {error}
                  {isPaid && <div className="mt-1 text-red-300/80">Nothing was charged unless a settlement link is shown.</div>}
                </div>
              )}

              {phase === "done" && (
                <button
                  type="button"
                  onClick={newAnalysis}
                  className="w-full py-2 rounded-xl border border-gray-700 text-sm text-gray-200 hover:border-gray-500"
                >
                  New analysis
                </button>
              )}
            </Card>

            {!demoOnly && agentInfo?.enabled && (
              <Card className="p-4">
                <RunTrail
                  phase={phase}
                  isPaid={Boolean(isPaid)}
                  price={service?.price ?? undefined}
                  serviceName={service?.name}
                  steps={runSteps}
                  agent={agentInfo}
                />
              </Card>
            )}

            {signedIn && (
              <Card className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white">My analyses</h2>
                  <button type="button" onClick={loadHistory} className="text-[11px] text-gray-500 hover:text-gray-200">
                    Refresh
                  </button>
                </div>
                {history === null && <p className="text-xs text-gray-500">Loading…</p>}
                {history?.length === 0 && <p className="text-xs text-gray-500">No analyses yet.</p>}
                <ul className="space-y-1 max-h-64 overflow-y-auto">
                  {history?.map((r) => (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => void openPast(r.id)}
                        className={`w-full text-left rounded-lg px-2.5 py-1.5 text-xs hover:bg-gray-800/70 ${
                          report?.id === r.id ? "bg-gray-800/70" : ""
                        }`}
                      >
                        <div className="flex justify-between gap-2">
                          <span className="font-mono text-blue-300 truncate">{r.service.split(".")[0]}</span>
                          <span className="text-gray-500 shrink-0">{r.created_at.slice(0, 16).replace("T", " ")}</span>
                        </div>
                        <div className="text-gray-400 truncate">
                          {r.params?.goal || r.inputs.map((i) => i.name).join(", ")}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </aside>
        </div>

        {/* Results */}
        {report && (
          <section ref={resultsRef} className="space-y-4 scroll-mt-20" aria-label="Analysis results">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-white">Report {report.id}</h2>
              <a href={report.result_url} target="_blank" rel="noreferrer" className="text-sm text-blue-300 hover:underline">
                Full result JSON
              </a>
            </div>
            <div className="flex items-center gap-1 border-b border-gray-800">
              {(
                [
                  ["ai", "AI report"],
                  ["data", "Charts & data"],
                  ["receipt", "Receipt"],
                ] as [Tab, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`px-4 py-2 text-sm -mb-px border-b-2 transition-colors ${
                    tab === key ? "border-blue-500 text-white" : "border-transparent text-gray-400 hover:text-gray-200"
                  }`}
                >
                  {label}
                  {key === "ai" && aiPhase === "writing" && <Spinner className="ml-2 h-3 w-3" />}
                </button>
              ))}
            </div>

            {tab === "ai" && (
              <Card className="p-6">
                {aiPhase === "idle" && (
                  directory?.aiReportsAvailable ? (
                    <div className="space-y-3">
                      <p className="text-sm text-gray-400">Sign in with your wallet to write a summary of this sample.</p>
                      <button type="button" disabled={!signedIn} onClick={() => writeAiReport(report.id)} className="rounded-lg bg-blue-600 px-3 py-2 text-sm disabled:opacity-50">
                        Write AI report{reportModels.length > 1 ? ` (${MODE_LABEL[reportMode]})` : ""}
                      </button>
                    </div>
                  ) : <p className="text-sm text-gray-400">AI reports are waiting for a provider configuration.</p>
                )}
                {aiPhase === "writing" && (
                  <div className="space-y-3">
                    <p className="text-sm text-gray-300 flex items-center gap-2">
                      <Spinner />
                      {reportMode === "deep"
                        ? "The reasoning model is thinking through your results… this can take a minute or two."
                        : "Writing your report from the results…"}
                    </p>
                    {[90, 75, 82, 60].map((w, i) => (
                      <div key={i} className="h-3 rounded bg-gray-800/60 animate-pulse" style={{ width: `${w}%` }} />
                    ))}
                  </div>
                )}
                {aiPhase === "error" && (
                  <div className="space-y-3">
                    <p className="text-sm text-amber-300">{aiError}</p>
                    <p className="text-xs text-gray-400">Your analysis is done and saved; only the written report is missing.</p>
                    <button
                      type="button"
                      onClick={() => writeAiReport(report.id)}
                      className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold"
                    >
                      Try again
                    </button>
                  </div>
                )}
                {aiPhase === "done" && aiReport && (
                  <div className="space-y-4">
                    {goal.trim() && (
                      <p className="text-xs text-gray-400">
                        Question: <span className="text-gray-200">{goal.trim()}</span>
                      </p>
                    )}
                    <Markdown text={aiReport.markdown} />
                    <p className="text-[11px] text-gray-500 border-t border-gray-800 pt-3">
                      Written by {aiReport.model}
                      {aiReport.mode ? ` (${MODE_LABEL[aiReport.mode]})` : ""} from the analysis results (hash{" "}
                      {short(aiReport.sha256)}). Library matches are likely identities, not confirmations.
                    </p>
                    {otherMode && signedIn && (
                      <button
                        type="button"
                        onClick={() => {
                          setReportMode(otherMode.mode);
                          void writeAiReport(report.id, otherMode.mode);
                        }}
                        className="px-3 py-1.5 rounded-lg border border-gray-700 hover:border-blue-500 text-gray-200 text-xs"
                      >
                        {otherMode.mode === "deep" ? "Rewrite with Deep reasoning" : "Show the Standard report"} · {otherMode.model}
                      </button>
                    )}
                  </div>
                )}
              </Card>
            )}

            {tab === "data" && result && (
              isTxExplain(result)
                ? <TxExplainView response={result} />
                : isDoseResponse(result)
                ? <DoseResponseView response={result} />
                : <GcmsResultsView response={result} />
            )}

            {tab === "receipt" && (
              <Card className="p-6">
                <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-3 text-sm">
                  <div>
                    <dt className="text-xs text-gray-500">Service</dt>
                    <dd className="font-mono text-blue-300 break-all">{report.service}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500">Report id · time</dt>
                    <dd className="font-mono text-gray-200">
                      {report.id} · {report.created_at}
                    </dd>
                  </div>
                  {report.payment && (
                    <div className="sm:col-span-2">
                      <dt className="text-xs text-gray-500">Payment</dt>
                      <dd className="text-gray-200">
                        {report.payment.amount} {report.payment.symbol} from{" "}
                        <span className="font-mono">{short(report.payment.from)}</span> ·{" "}
                        <a className="text-blue-400 hover:text-blue-300 font-mono" href={explorerTx(report.payment.tx, report.payment.network)} target="_blank" rel="noreferrer">
                          {short(report.payment.tx)} ↗
                        </a>
                      </dd>
                    </div>
                  )}
                  {report.payment && fundStep?.link && (
                    <div className="sm:col-span-2">
                      <dt className="text-xs text-gray-500">Funded by a Uniswap swap</dt>
                      <dd className="text-gray-200">
                        {fundStep.detail} ·{" "}
                        <a className="text-pink-300 hover:text-pink-200 font-mono" href={fundStep.link} target="_blank" rel="noreferrer">
                          {short(fundStep.link.split("/").pop() ?? "")} ↗
                        </a>
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-xs text-gray-500">Analysis code hash</dt>
                    <dd className="font-mono text-gray-200">{short(report.code_sha256)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500">Result hash</dt>
                    <dd className="font-mono text-gray-200">{short(report.result_sha256)}</dd>
                  </div>
                  {report.inputs.map((input) => (
                    <div key={input.sha256}>
                      <dt className="text-xs text-gray-500">Input · {input.name}</dt>
                      <dd className="font-mono text-gray-200">
                        {short(input.sha256)} <span className="text-gray-500">({mb(input.bytes)})</span>
                      </dd>
                    </div>
                  ))}
                  {aiReport && (
                    <div>
                      <dt className="text-xs text-gray-500">AI report hash · model</dt>
                      <dd className="font-mono text-gray-200">
                        {short(aiReport.sha256)} · {aiReport.model}
                      </dd>
                    </div>
                  )}
                </dl>
                <a
                  href={report.result_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block mt-5 text-xs text-blue-400 hover:text-blue-300"
                >
                  Download full result (JSON) ↗
                </a>
              </Card>
            )}
          </section>
        )}
        </div>

        {/* Optional: a free, private peak profile of the user's own file (no agent, no payment). */}
        {privateAnalysesAvailable && (
          <section className="space-y-4">
            <button
              type="button" className="text-sm text-blue-300 hover:underline"
              aria-expanded={showPrivate} aria-controls="private-analysis" onClick={() => setShowPrivate((visible) => !visible)}
            >
              {showPrivate ? "Hide the free private analysis" : "Or analyze a private mzML file for free (peak profile, no payment)"}
            </button>
            <div id="private-analysis" hidden={!showPrivate}>
              <PrivateAnalysis
                key={signedIn ? session?.address : "signed-out"} signedIn={signedIn}
                standardChat={directory?.standardChatAvailable === true} deepChat={directory?.deepChatAvailable === true}
              />
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
