/**
 * Read-only side: find services by ENS name, check their track record, call them.
 * Used by the CLI and by the MCP server (src/mcp.ts) that AI agents connect to.
 */
import { normalize } from "viem/ens";
import { MAX_PER_RUN, NETWORKS, agentAddress, decode, signPayment, type PaymentRequired } from "./x402.js";
import { checkBeforePaying, formatChecklist, type TrustResult } from "./trust.js";
import {
  CODE_KEY,
  PAYMENT_KEY,
  PRICE_KEY,
  REPORTS_KEY,
  SERVICE_KEY,
  SERVICE_RECORD_KEYS,
  SERVICES_KEY,
  apiUrl,
  defaultParent,
  publicClient,
} from "./config.js";
import { loadDeployment } from "./plan.js";
import {
  AGENT_REGISTRY,
  PAYMENT_PREFERENCE_KEY,
  agentRegistrationKey,
  evmCoinType,
  parseInteropList,
  readProfile,
} from "./v2.js";

export type Records = Record<string, string | null>;

/** On the parent: the name of the third-party market (ens/src/market.ts). */
const MARKET_KEY = "xyz.invoka.market";

export interface ServiceInfo {
  name: string;
  records: Records;
  /** Parsed `xyz.invoka.service` record. */
  service: { v: number; input: string; files: string; run: string; fields?: string } | null;
  /** ENS addr record: the wallet that gets paid. */
  address: string | null;
  /** e.g. "0.50 USDC", or null when the service is free. */
  price: string | null;
  /** Parsed `xyz.invoka.payment` record: x402 network and token. */
  payment: { protocol?: string; network?: string; token?: string; decimals?: number } | null;
  /** ENSIP-31 payment preference: accepted assets by chain, with the ENSIP-11 address paid there. */
  paymentPreference: { network: string; asset: string | null; payTo: string | null }[] | null;
  /** ERC-8004 identity, when the name carries the ENSIP-25 link to it. */
  identity: { agentId: number; registry: string } | null;
}

/** ENSIP-31 entries of a name, each with the name's address on that chain (ENSIP-11). */
export async function readPaymentPreference(name: string): Promise<ServiceInfo["paymentPreference"]> {
  const raw = await readProfile(name, { kind: "data", key: PAYMENT_PREFERENCE_KEY });
  const entries = raw ? parseInteropList(raw as `0x${string}`) : null;
  if (!entries) return null;
  return Promise.all(
    entries.map(async (e) => ({
      network: `eip155:${e.chainId}`,
      asset: e.address,
      payTo: (await readProfile(name, { kind: "addr", coinType: evmCoinType(e.chainId) })) || null,
    })),
  );
}

/** The ERC-8004 id registered for the name (ens/deployments), if ENS confirms it (ENSIP-25). */
export async function readIdentity(name: string): Promise<ServiceInfo["identity"]> {
  const agentId = loadDeployment(defaultParent).erc8004?.agents[name];
  if (agentId === undefined) return null;
  const linked = await readProfile(name, { kind: "text", key: agentRegistrationKey(agentId) });
  return linked === "1" ? { agentId, registry: AGENT_REGISTRY } : null;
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
  const [records, address, paymentPreference, identity] = await Promise.all([
    readRecords(name, SERVICE_RECORD_KEYS),
    readAddress(name),
    readPaymentPreference(name),
    readIdentity(name),
  ]);
  let service: ServiceInfo["service"] = null;
  try {
    service = records[SERVICE_KEY] ? JSON.parse(records[SERVICE_KEY]!) : null;
  } catch {
    service = null;
  }
  let payment: ServiceInfo["payment"] = null;
  try {
    payment = records[PAYMENT_KEY] ? JSON.parse(records[PAYMENT_KEY]!) : null;
  } catch {
    payment = null;
  }
  return { name, records, service, address, price: records[PRICE_KEY] ?? null, payment, paymentPreference, identity };
}

/** All services under a parent name, optionally filtered by a free-text query. */
/**
 * Third-party services: the parent's xyz.invoka.market record names the market (default
 * market.<parent>), whose xyz.invoka.services lists the labels sellers have listed.
 */
export async function listMarketNames(parent = defaultParent): Promise<string[]> {
  const pointer = (await readText(parent, MARKET_KEY)) || `${process.env.MARKET_LABEL || "market"}.${parent}`;
  const roster = (await readText(pointer, SERVICES_KEY)) || "";
  return roster
    .split(",")
    .map((l) => l.trim())
    .filter((l) => /^[a-z0-9-]{3,32}$/.test(l))
    .map((l) => `${l}.${pointer}`);
}

export async function findServices(query?: string, parent = defaultParent): Promise<ServiceInfo[]> {
  const names = [...(await listServiceNames(parent)), ...(await listMarketNames(parent).catch(() => []))];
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

/**
 * USE_LOCAL_API=1 (local testing): call API_URL instead of the host an ENS record names, keeping the
 * path. Every check still compares against the ENS records, as in the web app.
 */
export function endpoint(url: string | null | undefined): string | null {
  if (!url || !/^https?:\/\//.test(url)) return null;
  if (process.env.USE_LOCAL_API !== "1") return url;
  const u = new URL(url);
  return `${apiUrl}${u.pathname}${u.search}`;
}

/** The hash the service reports for the code it runs now (its manifest, agent-endpoint[web]). */
export async function runningCodeHash(info: ServiceInfo): Promise<string | null> {
  const url = endpoint(info.records["agent-endpoint[web]"]);
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const manifest = (await res.json()) as { code_sha256?: unknown };
    return typeof manifest.code_sha256 === "string" ? manifest.code_sha256 : null;
  } catch {
    return null;
  }
}

/**
 * The agent's four checks before it signs (trust.ts, the same checklist as the web app): the name
 * resolves, the running code hash is the one on ENS, the 402 terms are the ENS terms, the price is
 * within the cap (AGENT_MAX_PER_RUN).
 */
export async function checkService(info: ServiceInfo, required: PaymentRequired | null, thirdParty = false): Promise<TrustResult> {
  return checkBeforePaying({
    name: info.name,
    onEns: Object.values(info.records).some(Boolean) || Boolean(info.address),
    ens: {
      address: info.address,
      price: info.price,
      network: info.payment?.network ?? null,
      token: info.payment?.token ?? null,
      decimals: info.payment?.decimals ?? 6,
      code: info.records[CODE_KEY] ?? null,
    },
    runningCode: await runningCodeHash(info),
    request: required,
    maxPerRun: MAX_PER_RUN,
    networks: NETWORKS,
    thirdParty,
  });
}

/**
 * Ask a service its price (an unpaid call answers 402 before reading any file) and run the four
 * checks on it. Never signs anything. Uses the manifest's upload endpoint, which answers 402 even
 * with no files, falling back to the run URL on ENS.
 */
export async function checkOnly(name: string): Promise<TrustResult & { http_status: number | null; checklist: string }> {
  const info = await describeService(name);
  let probeUrl: string | null = null;
  try {
    const manifestUrl = endpoint(info.records["agent-endpoint[web]"]);
    if (manifestUrl) {
      const manifest = (await (await fetch(manifestUrl, { signal: AbortSignal.timeout(15_000) })).json()) as {
        endpoints?: { run?: string };
      };
      probeUrl = endpoint(manifest.endpoints?.run);
    }
  } catch {
    probeUrl = null;
  }
  probeUrl ??= endpoint(info.service?.run);
  let required: PaymentRequired | null = null;
  let status: number | null = null;
  if (probeUrl) {
    try {
      const res = await fetch(probeUrl, { method: "POST", signal: AbortSignal.timeout(15_000) });
      status = res.status;
      required = res.status === 402 ? decode<PaymentRequired>(res.headers.get("PAYMENT-REQUIRED")) : null;
    } catch {
      status = null;
    }
  }
  const trust = await checkService(info, required);
  return { ...trust, http_status: status, checklist: formatChecklist(trust) };
}

/** What a paying path returns when a check fails: nothing was signed. */
export function refusal(trust: TrustResult) {
  return {
    refused: true,
    paid: false,
    service: trust.name,
    reason: trust.reason,
    checks: trust.checks,
    checklist: formatChecklist(trust),
  };
}

/** Past runs (from the reports URL on ENS) and whether the endpoint runs the code ENS says. */
export async function trackRecord(info: ServiceInfo): Promise<TrackRecord | null> {
  const reportsUrl = endpoint(info.records[REPORTS_KEY]);
  if (!reportsUrl) return null;
  const res = await fetch(`${reportsUrl}?limit=5`);
  if (!res.ok) return null;
  const data = (await res.json()) as {
    stats: { runs: number; last_run_at: string | null };
    reports: TrackRecord["recent"];
  };

  const running = info.records[CODE_KEY] ? await runningCodeHash(info) : null;
  const codeMatches = running ? running === info.records[CODE_KEY] : null;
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

/**
 * Resolve the run URL from ENS, then use the declared input mode. Demo services
 * run their bundled sample; others take public file URLs. Paid services answer
 * 402 (x402). The agent then runs its four checks (checkService); if any fails it
 * returns { refused: true, checks } and signs nothing. With AGENT_PRIVATE_KEY set
 * and every check passed, it signs the payment and retries.
 */
export async function callService(
  name: string,
  fileUrls: string[],
  noiseThresholdPercent?: number,
  goal?: string,
  input?: Record<string, string>,
): Promise<unknown> {
  const info = await describeService(name);
  const runUrl = endpoint(info.service?.run);
  if (!runUrl) throw new Error(`${name} has no ${SERVICE_KEY} record with a run URL.`);
  const demo = info.service?.input === "demo";
  // Text-input services (e.g. explain-tx) take {"input": {...}} instead of files.
  const text = info.service?.input === "text";
  if (demo && (fileUrls.length > 0 || noiseThresholdPercent !== undefined)) {
    throw new Error(`${name} runs its bundled demo sample without arguments.`);
  }
  if (text && !input) {
    throw new Error(`${name} takes an input object (fields: ${info.service?.fields ?? "see agent-context"}), not files.`);
  }
  if (!demo && !text && fileUrls.length === 0) {
    throw new Error(`${name} needs at least one public mzML file URL.`);
  }
  const body = demo ? undefined : JSON.stringify(text ? { input, goal: goal ?? null } : {
    file_urls: fileUrls,
    noise_threshold_percent: noiseThresholdPercent ?? null,
    goal: goal ?? null,
  });
  const post = (headers: Record<string, string> = {}) =>
    fetch(runUrl, { method: "POST", headers: body ? { "content-type": "application/json", ...headers } : headers, body });

  let res = await post();
  let paidBy: string | null = null;
  let checks: TrustResult["checks"] | null = null;
  if (res.status === 402) {
    const required = decode<PaymentRequired>(res.headers.get("PAYMENT-REQUIRED"));
    // The four checks come first, with or without a key: a refusal signs nothing.
    const trust = await checkService(info, required);
    if (!trust.ok || !trust.option || !required) return refusal(trust);
    if (!agentAddress) {
      return { payment_required: required, checks: trust.checks, note: "Set AGENT_PRIVATE_KEY to let this agent pay." };
    }
    res = await post({ "PAYMENT-SIGNATURE": await signPayment(required, trust.option) });
    paidBy = agentAddress;
    checks = trust.checks;
  }
  const out = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(`${name} failed (${res.status}): ${JSON.stringify(out)}`);
  const settlement = decode<Record<string, unknown>>(res.headers.get("PAYMENT-RESPONSE"));
  return paidBy ? { ...out, x402: { paid_by: paidBy, settlement, checks } } : out;
}

/**
 * Call a third-party service (`xyz.invoka.service` input "json"): POST {"input": ...} to the run URL
 * from ENS. Paid with x402 exactly like callService: the 402 must match the name's ENS records.
 */
export async function callJsonService(name: string, input: unknown): Promise<unknown> {
  const info = await describeService(name);
  const runUrl = info.service?.run;
  if (!runUrl) throw new Error(`${name} has no ${SERVICE_KEY} record with a run URL.`);
  if (info.service?.input !== "json") throw new Error(`${name} takes files, not JSON input: use run_service.`);
  const body = JSON.stringify({ input });
  const post = (headers: Record<string, string> = {}) =>
    fetch(runUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, redirect: "manual" });
  let res = await post();
  let paidBy: string | null = null;
  if (res.status === 402) {
    const required = decode<PaymentRequired>(res.headers.get("PAYMENT-REQUIRED"));
    // The same four checks as callService; a seller's code hash counts as declared (thirdParty).
    const trust = await checkService(info, required, true);
    if (!trust.ok || !trust.option || !required) return refusal(trust);
    if (!agentAddress) {
      return { payment_required: required, checks: trust.checks, note: "Set AGENT_PRIVATE_KEY to let this agent pay." };
    }
    res = await post({ "PAYMENT-SIGNATURE": await signPayment(required, trust.option) });
    paidBy = agentAddress;
  }
  const out = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(`${name} failed (${res.status}): ${JSON.stringify(out)}`);
  const settlement = decode<Record<string, unknown>>(res.headers.get("PAYMENT-RESPONSE"));
  return paidBy ? { ...out, x402: { paid_by: paidBy, settlement } } : out;
}
