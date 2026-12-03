"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { parseUnits } from "viem";
import { sepolia } from "wagmi/chains";
import { useConnection, usePublicClient, useSwitchChain, useWriteContract } from "wagmi";
import { GcmsResultsView } from "@/components/GcmsResultsView";
import { WalletBar, type Session } from "@/components/WalletBar";
import { erc20Abi } from "@/lib/wagmi";
import type { GcmsApiResponse } from "@/types/gcms";

interface ServiceEntry {
  name: string;
  label: string;
  onEns: boolean;
  records: Record<string, string | null>;
  manifest: {
    title?: string;
    code_sha256?: string;
    input?: { min_files: number; max_files: number };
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
  payment: { tx: string; from: string; amount: string; symbol: string } | null;
}

const short = (hash?: string | null) => (hash ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : "—");

function Badge({ ok, children }: { ok: boolean | null; children: React.ReactNode }) {
  const tone =
    ok === null
      ? "bg-gray-800 text-gray-400 border-gray-700"
      : ok
        ? "bg-emerald-950 text-emerald-300 border-emerald-800"
        : "bg-amber-950 text-amber-300 border-amber-800";
  return <span className={`text-[11px] px-2 py-0.5 rounded-full border ${tone}`}>{children}</span>;
}

export default function HomePage() {
  const [directory, setDirectory] = useState<ServicesResponse | null>(null);
  const [loadingServices, setLoadingServices] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [noiseThreshold, setNoiseThreshold] = useState("2.5");
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [result, setResult] = useState<GcmsApiResponse | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [walletRefresh, setWalletRefresh] = useState(0);
  // A payment that was made but not used (the run failed): reuse it on retry.
  const [unusedPayment, setUnusedPayment] = useState<{ service: string; tx: string } | null>(null);
  const { address, chainId } = useConnection();
  const { writeContractAsync } = useWriteContract();
  const { switchChainAsync } = useSwitchChain();
  const publicClient = usePublicClient({ chainId: sepolia.id });

  const loadServices = useCallback(async () => {
    setLoadingServices(true);
    try {
      const res = await fetch("/api/services", { cache: "no-store" });
      const data = (await res.json()) as ServicesResponse;
      setDirectory(data);
      setSelected((prev) => prev ?? data.services?.[0]?.name ?? null);
    } catch (err) {
      setDirectory({
        parent: "",
        chain: "",
        source: "api",
        demoOnly: false,
        services: [],
        error: err instanceof Error ? err.message : "Could not load services.",
      });
    } finally {
      setLoadingServices(false);
    }
  }, []);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  const service = useMemo(
    () => directory?.services.find((s) => s.name === selected) ?? null,
    [directory, selected],
  );
  const minFiles = service?.manifest?.input?.min_files ?? 1;
  const maxFiles = service?.manifest?.input?.max_files ?? 10;
  const fileCountOk = files.length >= minFiles && files.length <= maxFiles;
  const demoOnly = directory?.demoOnly === true;

  const pickFiles = (list: FileList | null) => {
    if (!list) return;
    setFiles(Array.from(list));
    setError(null);
  };

  const isPaid = Boolean(service?.price && service?.payment);
  const signedIn = Boolean(session && address && session.address === address.toLowerCase());

  /** Send the price from the wallet to the service's ENS address. Returns the tx hash. */
  const pay = async (s: ServiceEntry): Promise<string> => {
    if (unusedPayment?.service === s.name) return unusedPayment.tx;
    if (!s.payment || !s.price || !s.address) throw new Error(`${s.name} has no price or address on ENS.`);
    if (s.payeeMismatch) throw new Error("The API's payee differs from the ENS address. Not paying.");
    if (chainId !== sepolia.id) await switchChainAsync({ chainId: sepolia.id });
    setStep(`Confirm the payment of ${s.price} in your wallet…`);
    const amount = parseUnits(s.price.split(" ")[0], s.payment.decimals);
    const hash = await writeContractAsync({
      address: s.payment.token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [s.address as `0x${string}`, amount],
      chainId: sepolia.id,
    });
    setStep("Waiting for the payment to be confirmed on Sepolia…");
    await publicClient?.waitForTransactionReceipt({ hash });
    setUnusedPayment({ service: s.name, tx: hash });
    setWalletRefresh((n) => n + 1);
    return hash;
  };

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!service) return;
    if (!demoOnly && !fileCountOk) {
      setError(`${service.name} needs ${minFiles === maxFiles ? minFiles : `${minFiles}–${maxFiles}`} file(s).`);
      return;
    }
    if (!demoOnly && !signedIn) {
      setError("Connect and sign in with your wallet first.");
      return;
    }
    setIsRunning(true);
    setError(null);
    setResult(null);
    setReport(null);
    const started = performance.now();
    try {
      setStep("Running the analysis…");
      let form: FormData | undefined;
      if (!demoOnly) {
        const paymentTx = isPaid ? await pay(service) : null;
        setStep("Running the analysis…");
        form = new FormData();
        if (paymentTx) form.append("payment_tx", paymentTx);
        for (const file of files) form.append("files", file);
        const noise = Number.parseFloat(noiseThreshold);
        form.append("noise_threshold_percent", Number.isFinite(noise) ? String(noise) : "2.5");
      }

      const res = await fetch(`/api/run?name=${encodeURIComponent(service.name)}`, {
        method: "POST",
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || data.error || `Request failed (${res.status})`);
      setUnusedPayment(null);
      setReport(data.report as Report);
      setResult(data.result as GcmsApiResponse);
      setElapsedMs(Math.round(performance.now() - started));
      void loadServices();
    } catch (err) {
      setError(err instanceof Error ? err.message.split("\n")[0] : "Run failed.");
    } finally {
      setIsRunning(false);
      setStep(null);
    }
  };

  return (
    <main className="max-w-6xl mx-auto px-4 py-8 space-y-8">
      <header className="border-b border-gray-800 pb-6 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Invoka</h1>
          <p className="text-sm text-gray-400 mt-1">
            Call any service by its ENS name.
          </p>
          {demoOnly && (
            <a className="mt-3 inline-block text-sm text-blue-300 hover:text-blue-200" href="/sponsors">
              Explore the lab purchasing demo
            </a>
          )}
        </div>
        <div className="flex flex-col items-end gap-2">
        {directory?.demoOnly === false && !directory.error && (
          <WalletBar onSession={setSession} refreshKey={walletRefresh} />
        )}
        {directory && !directory.error && (
          <div className="text-xs text-gray-400 text-right">
            <div>
              Services under <span className="font-mono text-gray-200">{directory.parent}</span> on{" "}
              {directory.chain}
            </div>
            <div className="mt-0.5">
              {directory.source === "ens" ? (
                <Badge ok>read from ENS</Badge>
              ) : (
                <Badge ok={false}>Showing draft ENS records from the API</Badge>
              )}
            </div>
          </div>
        )}
        </div>
      </header>

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-300 uppercase tracking-wide">Service directory</h2>
          <button type="button" onClick={loadServices} className="text-xs text-blue-400 hover:text-blue-300">
            {loadingServices ? "Loading…" : "Refresh"}
          </button>
        </div>

        {directory?.error && (
          <div className="text-sm text-red-300 bg-red-950/50 border border-red-900 rounded-lg p-3">
            {directory.error}
          </div>
        )}
        {!loadingServices && directory && directory.services.length === 0 && !directory.error && (
          <div className="text-sm text-gray-400 bg-gray-900 border border-gray-800 rounded-lg p-4">
            No services found on ENS and the API is unreachable. Start the API or publish the records.
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {directory?.services.map((s) => (
            <button
              key={s.name}
              type="button"
              onClick={() => {
                setSelected(s.name);
                setError(null);
              }}
              className={`text-left rounded-xl border p-4 transition-colors ${
                s.name === selected
                  ? "border-blue-500 bg-blue-950/30"
                  : "border-gray-800 bg-gray-900 hover:border-gray-600"
              }`}
            >
              <div className="font-mono text-sm text-white break-all">{s.name}</div>
              <p className="text-xs text-gray-400 mt-2 line-clamp-3">{s.records.description}</p>
              <div className="flex flex-wrap gap-1.5 mt-3">
                <Badge ok={s.payeeMismatch ? false : null}>{s.price ?? "free"}</Badge>
                <Badge ok={s.trackRecord ? s.trackRecord.runs > 0 : null}>
                  {s.trackRecord ? `${s.trackRecord.runs} report(s)` : "no reports"}
                </Badge>
                <Badge ok={s.codeMatchesEns}>
                  {s.codeMatchesEns === null ? "code unchecked" : s.codeMatchesEns ? "code matches ENS" : "code differs from ENS"}
                </Badge>
              </div>
            </button>
          ))}
        </div>

        {service && (
          <details className="bg-gray-900 border border-gray-800 rounded-xl">
            <summary className="cursor-pointer px-4 py-3 text-xs text-gray-300">
              {service.onEns ? "Published" : "Draft"} ENS records for <span className="font-mono">{service.name}</span>
            </summary>
            <table className="w-full text-xs">
              <tbody>
                {Object.entries(service.records).map(([key, value]) => (
                  <tr key={key} className="border-t border-gray-800 align-top">
                    <td className="px-4 py-2 font-mono text-gray-400 whitespace-nowrap">{key}</td>
                    <td className="px-4 py-2 font-mono text-gray-200 break-all">{value ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </section>

      {demoOnly ? (
        <form onSubmit={handleRun} className="bg-gray-900 border border-gray-800 rounded-xl p-6 space-y-4">
          <h2 className="text-lg font-semibold text-white">Profile a synthetic GC-MS sample</h2>
          <p className="text-sm text-gray-400">
            View the chromatogram, integrated peaks and a report with the sample, analysis code and result hashes.
          </p>
          <button
            type="submit"
            disabled={isRunning || !service?.manifest}
            className="py-2.5 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-400 text-white font-semibold text-sm"
          >
            {isRunning ? "Running analysis…" : "Run demo sample"}
          </button>
        </form>
      ) : directory && !directory.error && (
      <form onSubmit={handleRun} className="bg-gray-900 border border-gray-800 rounded-xl p-6 space-y-6">
        <h2 className="text-sm font-semibold text-gray-300 uppercase tracking-wide">Upload data and run</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="md:col-span-2">
            <label
              htmlFor="mzml-input"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                pickFiles(e.dataTransfer.files);
              }}
              className="flex flex-col items-center justify-center w-full h-40 border-2 border-dashed border-gray-700 hover:border-blue-500 rounded-xl bg-gray-950/60 cursor-pointer transition-colors p-4 text-center"
            >
              <p className="text-sm font-semibold text-blue-400">
                {files.length > 0
                  ? `${files.length} file${files.length > 1 ? "s" : ""} selected (click or drop to replace)`
                  : "Click or drop .mzML / .mzML.gz files here"}
              </p>
              <p className="text-xs text-gray-500 mt-1">
                {service
                  ? `${service.label} takes ${minFiles === maxFiles ? minFiles : `${minFiles}–${maxFiles}`} file(s).`
                  : "Pick a service first."}
              </p>
              <input
                id="mzml-input"
                type="file"
                accept=".mzml,.mzML,.gz"
                multiple
                onChange={(e) => pickFiles(e.target.files)}
                className="hidden"
              />
            </label>
            {files.length > 0 && (
              <div className="mt-3 flex items-center justify-between gap-2 bg-gray-950/70 border border-gray-800 rounded-lg px-3 py-2">
                <ul className="text-xs text-gray-300 space-y-0.5">
                  {files.map((f, idx) => (
                    <li key={`${f.name}-${idx}`}>
                      {f.name} <span className="text-gray-500">({(f.size / (1024 * 1024)).toFixed(2)} MB)</span>
                    </li>
                  ))}
                </ul>
                <button type="button" onClick={() => setFiles([])} className="text-xs text-gray-400 hover:text-red-400">
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="bg-gray-950/60 border border-gray-800 rounded-xl p-4 flex flex-col justify-between gap-4">
            <div>
              <label htmlFor="noise-threshold" className="block text-xs font-medium text-gray-300 mb-1">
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
                className="w-full px-3 py-2 text-sm bg-gray-900 border border-gray-700 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <button
              type="submit"
              disabled={isRunning || !service || !fileCountOk || !signedIn}
              className="w-full py-2.5 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:text-gray-400 disabled:cursor-not-allowed text-white font-semibold text-sm transition-colors break-all"
            >
              {isRunning
                ? "Working…"
                : !service
                  ? "Run"
                  : isPaid
                    ? unusedPayment?.service === service.name
                      ? `Retry ${service.label} (already paid)`
                      : `Pay ${service.price} & run ${service.label}`
                    : `Run ${service.name}`}
            </button>
          </div>
        </div>
        {!signedIn && (
          <p className="text-xs text-amber-300">Connect and sign in with your wallet (top right) to run a service.</p>
        )}
        {step && <p className="text-xs text-blue-300">{step}</p>}
        {isPaid && service?.address && (
          <p className="text-xs text-gray-500">
            Payment goes to <span className="font-mono">{service.name}</span> ({service.address}), the address on its ENS name.
          </p>
        )}
      </form>)}

      {error && (
        <div className="bg-red-950/60 border border-red-800 text-red-200 rounded-xl p-4 text-sm">
          <span className="font-semibold">Error:</span> {error}
        </div>
      )}

      {report && (
        <section className="bg-gray-900 border border-gray-800 rounded-xl p-5 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Report {report.id}</h2>
            {elapsedMs !== null && <span className="text-gray-400">{(elapsedMs / 1000).toFixed(2)}s</span>}
          </div>
          <div className="grid sm:grid-cols-2 gap-x-6 gap-y-1 font-mono text-gray-300">
            <div><span className="text-gray-500">service</span> {report.service}</div>
            <div><span className="text-gray-500">time</span> {report.created_at}</div>
            <div><span className="text-gray-500">code</span> {short(report.code_sha256)}</div>
            <div><span className="text-gray-500">result</span> {short(report.result_sha256)}</div>
            {report.payment && (
              <div className="sm:col-span-2">
                <span className="text-gray-500">paid</span> {report.payment.amount} {report.payment.symbol} from{" "}
                {short(report.payment.from)} ·{" "}
                <a className="text-blue-400 hover:text-blue-300" href={`https://sepolia.etherscan.io/tx/${report.payment.tx}`} target="_blank" rel="noreferrer">
                  {short(report.payment.tx)}
                </a>
              </div>
            )}
            {report.inputs.map((input) => (
              <div key={input.sha256}>
                <span className="text-gray-500">input</span> {input.name} {short(input.sha256)}
              </div>
            ))}
          </div>
          <a href={report.result_url} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">
            Full result JSON
          </a>
        </section>
      )}

      {result && (
        <section className="space-y-4">
          <h2 className="text-xl font-bold text-white">Results</h2>
          <GcmsResultsView response={result} />
        </section>
      )}
    </main>
  );
}
