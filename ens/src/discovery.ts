/**
 * Read-only side: find services by ENS name, check their track record, call them.
 * Used by the CLI and by the MCP server (src/mcp.ts) that AI agents connect to.
 */
import { normalize } from "viem/ens";
import {
  CODE_KEY,
  PRICE_KEY,
  REPORTS_KEY,
  SERVICE_KEY,
  SERVICE_RECORD_KEYS,
  SERVICES_KEY,
  defaultParent,
  publicClient,
} from "./config.js";

export type Records = Record<string, string | null>;

export interface ServiceInfo {
  name: string;
  records: Records;
  /** Parsed `xyz.invoka.service` record. */
  service: { v: number; input: string; files: string; run: string } | null;
  /** ENS addr record: the wallet that gets paid. */
  address: string | null;
  /** e.g. "0.50 USDC", or null when the service is free. */
  price: string | null;
}

export interface TrackRecord {
  runs: number;
  last_run_at: string | null;
  recent: { id: string; created_at: string; code_sha256: string; result_sha256: string }[];
  /** True when the code hash the endpoint reports matches the one on ENS. */
  code_matches_ens: boolean | null;
}

export async function readText(name: string, key: string): Promise<string | null> {
  try {
    return (await publicClient.getEnsText({ name: normalize(name), key })) ?? null;
  } catch {
    return null;
  }
}

export async function readRecords(name: string, keys: readonly string[]): Promise<Records> {
  const values = await Promise.all(keys.map((k) => readText(name, k)));
  return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

/** Labels listed on the parent name, e.g. ["gcms-profile", ...] -> full ENS names. */
export async function listServiceNames(parent = defaultParent): Promise<string[]> {
  const list = await readText(parent, SERVICES_KEY);
  if (!list) return [];
  return list
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((label) => `${label}.${parent}`);
}

export async function readAddress(name: string): Promise<string | null> {
  try {
    return (await publicClient.getEnsAddress({ name: normalize(name) })) ?? null;
  } catch {
    return null;
  }
}

export async function describeService(name: string): Promise<ServiceInfo> {
  const [records, address] = await Promise.all([
    readRecords(name, SERVICE_RECORD_KEYS),
    readAddress(name),
  ]);
  let service: ServiceInfo["service"] = null;
  try {
    service = records[SERVICE_KEY] ? JSON.parse(records[SERVICE_KEY]!) : null;
  } catch {
    service = null;
  }
  return { name, records, service, address, price: records[PRICE_KEY] ?? null };
}

/** All services under a parent name, optionally filtered by a free-text query. */
export async function findServices(query?: string, parent = defaultParent): Promise<ServiceInfo[]> {
  const names = await listServiceNames(parent);
  const infos = await Promise.all(names.map(describeService));
  if (!query) return infos;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return infos.filter((info) => {
    const text = [info.name, info.records.description, info.records["agent-context"]]
      .join(" ")
      .toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** Past runs (from the reports URL on ENS) and whether the endpoint runs the code ENS says. */
export async function trackRecord(info: ServiceInfo): Promise<TrackRecord | null> {
  const reportsUrl = info.records[REPORTS_KEY];
  if (!reportsUrl) return null;
  const res = await fetch(`${reportsUrl}?limit=5`);
  if (!res.ok) return null;
  const data = (await res.json()) as {
    stats: { runs: number; last_run_at: string | null };
    reports: TrackRecord["recent"];
  };

  let codeMatches: boolean | null = null;
  const manifestUrl = info.records["agent-endpoint[web]"];
  if (manifestUrl && info.records[CODE_KEY]) {
    try {
      const manifest = (await (await fetch(manifestUrl)).json()) as { code_sha256?: string };
      codeMatches = manifest.code_sha256 === info.records[CODE_KEY];
    } catch {
      codeMatches = null;
    }
  }
  return {
    ...data.stats,
    recent: data.reports.map(({ id, created_at, code_sha256, result_sha256 }) => ({
      id,
      created_at,
      code_sha256,
      result_sha256,
    })),
    code_matches_ens: codeMatches,
  };
}

/** Resolve the run URL from ENS, then use the declared input mode. */
export async function callService(
  name: string,
  fileUrls: string[],
  noiseThresholdPercent?: number,
  paymentTx?: string,
): Promise<unknown> {
  const info = await describeService(name);
  const runUrl = info.service?.run;
  if (!runUrl) throw new Error(`${name} has no ${SERVICE_KEY} record with a run URL.`);
  const demo = info.service?.input === "demo";
  if (demo && (fileUrls.length > 0 || noiseThresholdPercent !== undefined || paymentTx)) {
    throw new Error(`${name} runs its bundled demo sample without arguments or payment.`);
  }
  if (!demo && fileUrls.length === 0) {
    throw new Error(`${name} needs at least one public mzML file URL.`);
  }
  const res = await fetch(runUrl, {
    method: "POST",
    headers: demo ? undefined : { "content-type": "application/json" },
    body: demo ? undefined : JSON.stringify({
      file_urls: fileUrls,
      noise_threshold_percent: noiseThresholdPercent ?? null,
      payment_tx: paymentTx ?? null,
    }),
  });
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (res.status === 402) return { payment_required: body };
  if (!res.ok) throw new Error(`${name} failed (${res.status}): ${JSON.stringify(body)}`);
  return body;
}
