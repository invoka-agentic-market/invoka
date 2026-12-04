"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { AgentChat } from "@/components/AgentChat";
import { GcmsResultsView } from "@/components/GcmsResultsView";
import { Card, friendlyError, short } from "@/components/ui";
import type { PrivateReport } from "@/lib/private-analyses";
import type { GcmsApiResponse } from "@/types/gcms";

async function read<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error ?? `Request failed (${response.status}).`);
  }
  return body as T;
}

const timestamp = (date: string) => new Date(date).toLocaleString();

export function PrivateAnalysis({ signedIn, standardChat, deepChat }: {
  signedIn: boolean;
  standardChat: boolean;
  deepChat: boolean;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [report, setReport] = useState<PrivateReport | null>(null);
  const [result, setResult] = useState<GcmsApiResponse | null>(null);
  const [history, setHistory] = useState<PrivateReport[] | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const fetchReport = useCallback(async (id: string) => {
    const current = await read<PrivateReport>(`/api/analyses/${id}`);
    setReport(current);
    setResult(null);
    const url = new URL(window.location.href);
    url.searchParams.set("analysis", current.id);
    window.history.replaceState(null, "", url);
    setResult(await read<GcmsApiResponse>(current.result_url));
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    const requested = new URL(window.location.href).searchParams.get("analysis");
    if (requested && /^[0-9]{13}[0-9a-f]{20}$/.test(requested)) {
      setStatus("Opening your saved report…");
      void fetchReport(requested).catch((err) => setError(friendlyError(err))).finally(() => setStatus(null));
    }
    void read<{ reports: PrivateReport[] }>("/api/analyses")
      .then(({ reports }) => setHistory(reports))
      .catch((err) => setError(friendlyError(err)));
  }, [signedIn, fetchReport]);

  async function run(id: string) {
    setStatus("Analyzing your sample…");
    const saved = await read<PrivateReport>(`/api/analyses/${id}`, { method: "POST" });
    setPendingId(null);
    setHistory((items) => [saved, ...(items ?? []).filter((item) => item.id !== saved.id)]);
    await fetchReport(saved.id);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!signedIn || !file || status) return;
    setError(null);
    setPendingId(null);
    try {
      setStatus("Preparing private upload…");
      const prepared = await read<{ id: string; pathname: string; token: string }>("/api/analyses", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, size: file.size }),
      });
      const { put } = await import("@vercel/blob/client");
      await put(prepared.pathname, file, {
        access: "private", token: prepared.token, contentType: "application/octet-stream",
        onUploadProgress: ({ percentage }) => setStatus(`Uploading your file… ${percentage}%`),
      });
      setPendingId(prepared.id);
      await run(prepared.id);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setStatus(null);
    }
  }

  async function open(id: string) {
    setError(null);
    setStatus("Opening your saved report…");
    try {
      await fetchReport(id);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setStatus(null);
    }
  }

  async function retry() {
    if (!pendingId || status) return;
    setError(null);
    try {
      await run(pendingId);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setStatus(null);
    }
  }

  return (
    <section className="space-y-5" aria-label="Private GC-MS analysis">
      <Card className="space-y-4 p-5 sm:p-7">
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold text-white sm:text-3xl">Analyze my sample</h1>
          <p className="max-w-2xl text-sm text-gray-300">
            Upload an mzML file to see its chromatogram and integrated peaks. Your reports are saved to your wallet.
          </p>
        </div>
        {signedIn ? (
          <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
            <div className="space-y-2">
              <label htmlFor="private-mzml" className="block text-sm font-medium text-gray-200">GC-MS file</label>
              <input
                id="private-mzml" type="file" accept=".mzml,.mzML,.gz" disabled={Boolean(status)}
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                className="block w-full rounded-lg border border-gray-700 bg-gray-950 p-2 text-sm text-gray-200 file:mr-3 file:rounded-md file:border-0 file:bg-blue-950 file:px-3 file:py-1 file:text-blue-200"
                aria-describedby="private-upload-limits"
              />
            </div>
            <button type="submit" disabled={!file || Boolean(status)} className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50">
              Upload and analyze
            </button>
          </form>
        ) : (
          <p className="rounded-lg bg-blue-950/50 p-3 text-sm text-blue-200">
            Connect your wallet and sign in to upload a file and reopen your reports.
          </p>
        )}
        <p id="private-upload-limits" className="text-xs text-gray-400">One .mzML or .mzML.gz file up to 24 MiB. Five uploads per wallet per day during the free pilot.</p>
        {status && <p role="status" className="text-sm text-blue-200">{status}</p>}
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
        {pendingId && !status && (
          <button type="button" onClick={retry} className="text-sm text-blue-300 hover:underline">Retry analysis on this upload</button>
        )}
      </Card>

      {report && (
        <Card className="space-y-4 p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="break-words text-lg font-semibold text-white">{report.inputs[0]?.name}</h2>
              <p className="mt-1 text-sm text-gray-400">
                {report.summary.samples[0]?.peak_count ?? 0} peaks · {report.summary.samples[0]?.total_scans ?? 0} scans
              </p>
            </div>
            <a href={`${report.result_url}?download=1`} className="text-sm text-blue-300 hover:underline">Download result JSON</a>
          </div>
          {report.summary.top_peaks.length > 0 && (
            <table className="w-full text-left text-sm">
              <thead className="text-gray-400">
                <tr><th scope="col">Peak</th><th scope="col">Retention (min)</th><th scope="col">Area (%)</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {report.summary.top_peaks.map((peak) => (
                  <tr key={peak.peak_number} className="text-gray-200">
                    <td className="py-2">{peak.peak_number}</td><td>{peak.rt_minutes}</td><td>{peak.area_percent}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result && <GcmsResultsView response={result} />}
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer">Report provenance</summary>
            <p className="mt-2 break-all font-mono">Input {report.inputs[0]?.sha256}</p>
            <p className="mt-1 break-all font-mono">Code {report.code_sha256}</p>
            <p className="mt-1 break-all font-mono">Result {report.result_sha256}</p>
          </details>
        </Card>
      )}

      {report && (standardChat || deepChat) && (
        <AgentChat
          key={report.id} signedIn={signedIn} files={[]} selected={null} reportId={report.id}
          privateReport standardAvailable={standardChat} deepAvailable={deepChat}
        />
      )}

      {signedIn && history && (
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-semibold text-white">My reports</h2>
          {history.length === 0 ? <p className="text-sm text-gray-400">Completed reports will appear here.</p> : (
            <ul className="divide-y divide-gray-800">
              {history.map((item) => (
                <li key={item.id}>
                  <button type="button" onClick={() => open(item.id)} disabled={Boolean(status)} className="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left hover:text-blue-200 disabled:opacity-50">
                    <span className="break-all text-sm">{item.inputs[0]?.name ?? short(item.id)}</span>
                    <span className="text-xs text-gray-400">{timestamp(item.created_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </section>
  );
}
