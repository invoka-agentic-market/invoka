/**
 * Reading paid runs from the API, server-side only.
 *
 * The API shows anyone a run's track record (hashes, payment, time) but keeps its content
 * (owner, question, file names, summary, result, AI report) for callers that send the shared
 * INVOKA_INTERNAL_API_SECRET. This server sends it and checks the signed-in owner itself.
 */
import { apiUrl } from "@/lib/ens";

export function internalHeaders(): Record<string, string> {
  const token = process.env.INVOKA_INTERNAL_API_SECRET;
  return token ? { "x-invoka-internal-token": token } : {};
}

export function apiGet(path: string): Promise<Response> {
  return fetch(`${apiUrl}${path}`, {
    cache: "no-store",
    headers: internalHeaders(),
    signal: AbortSignal.timeout(10_000),
  });
}

export interface RunReport extends Record<string, unknown> {
  id: string;
  user?: string | null;
  payment?: { from?: string } | null;
}

/** The wallet a run belongs to: the signed-in person who asked, or else the payer. */
export function reportOwner(report: RunReport): string {
  return (report.user || report.payment?.from || "").toLowerCase();
}

/**
 * A run's report if `wallet` owns it, or if it is the bundled public sample (no owner, no
 * payment); null if it does not exist or is someone else's.
 */
export async function ownedReport(id: string, wallet: string): Promise<RunReport | null> {
  if (!/^[0-9a-f]{16}$/.test(id)) return null;
  const res = await apiGet(`/reports/${id}`);
  if (!res.ok) return null;
  const report = (await res.json()) as RunReport;
  const owner = reportOwner(report);
  if (!owner) return report.private ? null : report;
  return owner === wallet.toLowerCase() ? report : null;
}
