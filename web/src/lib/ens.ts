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
/** Demo mode (bundled sample only, no payments) is opt-in, also on Vercel. */
export const demoOnly = process.env.INVOKA_DEMO_ONLY === "1";
/** Hosted on Vercel: files go to private Blob storage first (Vercel caps request bodies at ~4.5 MB). */
export const blobUploads =
  process.env.VERCEL === "1" && Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);

function publicOrigin(): string {
  const host = process.env.VERCEL_ENV === "production"
    ? process.env.VERCEL_PROJECT_PRODUCTION_URL
    : process.env.VERCEL_URL;
  return new URL(process.env.PUBLIC_URL || (host ? `https://${host}` : apiUrl)).origin;
}

export function serviceEndpoint(value: string | null | undefined, path: string): string | null {
  if (!value) return null;
  if (!demoOnly) return /^https?:\/\//.test(value) ? value : null;
  try {
    const candidate = new URL(value);
    if (candidate.origin !== publicOrigin() || candidate.pathname !== path
      || candidate.search || candidate.hash || candidate.username || candidate.password) {
      return null;
    }
    return `${apiUrl}${path}`;
  } catch {
    return null;
  }
}

export const ensClient = createPublicClient({
  chain: ensChain,
  transport: http(process.env.RPC_URL || undefined, { timeout: 3500, retryCount: 0 }),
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
    input?: { mode?: "demo" | "upload"; min_files: number; max_files: number };
    endpoints?: { run: string; reports: string; run_from_urls?: string };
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
    const res = await fetch(url, {
      cache: "no-store", signal: AbortSignal.timeout(8000), redirect: demoOnly ? "error" : "follow",
    });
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
  const labels = list.split(",").map((label) => label.trim()).filter(Boolean);
  const names = labels.filter((label) => !demoOnly || label === "gcms-profile")
    .map((label) => `${label}.${parentName}`);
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
  demoOnly: boolean;
  services: ServiceEntry[];
}> {
  let [ens, draft] = await Promise.all([fromEns(), demoOnly ? fromApi() : undefined]);
  if (demoOnly) {
    // Show the published record only when it describes this exact deployment.
    ens = ens.filter(({ name, records }) => {
      const expected = draft?.find((entry) => entry.name === name)?.records;
      return expected && SERVICE_KEYS.every((key) => (records[key] || "") === (expected[key] || ""));
    });
  }
  const source = ens.length > 0 ? "ens" : "api";
  const raw = ens.length > 0 ? ens : draft ?? await fromApi();

  const services = await Promise.all(
    raw.map(async ({ name, records }): Promise<ServiceEntry> => {
      const label = name.split(".")[0];
      const path = `/services/${label}`;
      const [manifest, reports] = await Promise.all([
        getJson<ServiceEntry["manifest"]>(serviceEndpoint(records["agent-endpoint[web]"], path)),
        getJson<{ stats: { runs: number; last_run_at: string | null } }>(
          serviceEndpoint(records[`${RECORD_PREFIX}.reports`], `${path}/reports`),
        ),
      ]);
      const codeOnEns = records[`${RECORD_PREFIX}.code`];
      const address = source === "ens" ? await readAddress(name) : manifest?.payment?.pay_to ?? null;
      const payTo = manifest?.payment?.pay_to;
      return {
        address,
        price: records[`${RECORD_PREFIX}.price`] || null,
        payment: parseJson<ServiceEntry["payment"]>(records[`${RECORD_PREFIX}.payment`]),
        payeeMismatch: Boolean(payTo && address && payTo.toLowerCase() !== address.toLowerCase()),
        name,
        label,
        onEns: source === "ens",
        records,
        manifest,
        trackRecord: reports?.stats ?? null,
        codeMatchesEns:
          source === "ens" && manifest?.code_sha256 && codeOnEns
            ? manifest.code_sha256 === codeOnEns
            : null,
      };
    }),
  );
  return { parent: parentName, chain: ensChain.name, source, demoOnly, services };
}
