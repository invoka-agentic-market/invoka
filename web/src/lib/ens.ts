/**
 * Server-side ENS reads: the UI finds services by their ENS names, not by a
 * hard-coded URL. Before the records are published, it falls back to the
 * records the API *would* publish (GET /ens/records) and marks them "not on ENS".
 */
import { createPublicClient, http } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize } from "viem/ens";

export const RECORD_PREFIX = "xyz.invoka";
const SERVICES_KEY = `${RECORD_PREFIX}.services`;
export const SERVICE_KEYS = [
  "description",
  "url",
  "agent-context",
  "agent-endpoint[mcp]",
  "agent-endpoint[web]",
  `${RECORD_PREFIX}.service`,
  `${RECORD_PREFIX}.code`,
  `${RECORD_PREFIX}.reports`,
  `${RECORD_PREFIX}.price`,
  `${RECORD_PREFIX}.payment`,
];

export const ensChain = process.env.ENS_CHAIN === "mainnet" ? mainnet : sepolia;
export const parentName = (process.env.ENS_PARENT_NAME || "invoka.eth").toLowerCase();
export const apiUrl = (process.env.API_URL || "http://localhost:8000").replace(/\/+$/, "");

export const ensClient = createPublicClient({
  chain: ensChain,
  transport: http(process.env.RPC_URL || undefined),
});

type Records = Record<string, string | null>;

export interface ServiceEntry {
  name: string;
  label: string;
  onEns: boolean;
  records: Records;
  manifest: {
    title?: string;
    code_sha256?: string;
    input?: { min_files: number; max_files: number };
    endpoints?: { run: string; reports: string };
    payment?: { pay_to: string; amount: string } | null;
  } | null;
  /** ENS addr record: the wallet that gets paid. */
  address: string | null;
  /** Price from ENS, e.g. "0.50 USDC"; null when free. */
  price: string | null;
  /** Token from ENS (`xyz.invoka.payment`). */
  payment: {
    protocol?: string;
    network?: string;
    chain: number;
    token: `0x${string}`;
    symbol: string;
    decimals: number;
  } | null;
  /** True when the API asks to be paid somewhere other than the ENS address. */
  payeeMismatch: boolean;
  trackRecord: { runs: number; last_run_at: string | null } | null;
  codeMatchesEns: boolean | null;
}

async function readText(name: string, key: string): Promise<string | null> {
  try {
    return (await ensClient.getEnsText({ name: normalize(name), key })) ?? null;
  } catch {
    return null;
  }
}

async function readRecords(name: string): Promise<Records> {
  const values = await Promise.all(SERVICE_KEYS.map((k) => readText(name, k)));
  return Object.fromEntries(SERVICE_KEYS.map((k, i) => [k, values[i]]));
}

async function getJson<T>(url: string | null | undefined): Promise<T | null> {
  if (!url || !/^https?:\/\//.test(url)) return null;
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

async function readAddress(name: string): Promise<string | null> {
  try {
    return (await ensClient.getEnsAddress({ name: normalize(name) })) ?? null;
  } catch {
    return null;
  }
}

function parseJson<T>(value: string | null | undefined): T | null {
  try {
    return value ? (JSON.parse(value) as T) : null;
  } catch {
    return null;
  }
}

async function fromEns(): Promise<{ name: string; records: Records }[]> {
  const list = await readText(parentName, SERVICES_KEY);
  if (!list) return [];
  const names = list.split(",").map((l) => `${l.trim()}.${parentName}`);
  return Promise.all(names.map(async (name) => ({ name, records: await readRecords(name) })));
}

async function fromApi(): Promise<{ name: string; records: Records }[]> {
  const data = await getJson<{ services: { name: string; records: Records }[] }>(
    `${apiUrl}/ens/records`,
  );
  return data?.services ?? [];
}

export async function listServices(): Promise<{
  parent: string;
  chain: string;
  source: "ens" | "api";
  services: ServiceEntry[];
}> {
  const ens = await fromEns();
  const source = ens.length > 0 ? "ens" : "api";
  const raw = ens.length > 0 ? ens : await fromApi();

  const services = await Promise.all(
    raw.map(async ({ name, records }): Promise<ServiceEntry> => {
      const manifest = await getJson<ServiceEntry["manifest"]>(records["agent-endpoint[web]"]);
      const reports = await getJson<{ stats: { runs: number; last_run_at: string | null } }>(
        records[`${RECORD_PREFIX}.reports`],
      );
      const codeOnEns = records[`${RECORD_PREFIX}.code`];
      const address = source === "ens" ? await readAddress(name) : manifest?.payment?.pay_to ?? null;
      const payTo = manifest?.payment?.pay_to;
      return {
        address,
        price: records[`${RECORD_PREFIX}.price`] ?? null,
        payment: parseJson<ServiceEntry["payment"]>(records[`${RECORD_PREFIX}.payment`]),
        payeeMismatch: Boolean(payTo && address && payTo.toLowerCase() !== address.toLowerCase()),
        name,
        label: name.split(".")[0],
        onEns: source === "ens",
        records,
        manifest,
        trackRecord: reports?.stats ?? null,
        codeMatchesEns:
          manifest?.code_sha256 && codeOnEns ? manifest.code_sha256 === codeOnEns : null,
      };
    }),
  );
  return { parent: parentName, chain: ensChain.name, source, services };
}
