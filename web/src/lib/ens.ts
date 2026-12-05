/**
 * Server-side ENS reads: the UI finds services by their ENS names, not by a
 * hard-coded URL. Before the records are published, it falls back to the
 * records the API *would* publish (GET /ens/records) and marks them "not on ENS".
 */
import { createPublicClient, createWalletClient, http, parseAbi, toHex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";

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
/**
 * USE_LOCAL_API=1 (local only, ignored on Vercel): service calls go to API_URL even though the
 * ENS records name the hosted endpoints. Price, payee and network are still checked against ENS.
 */
const useLocalApi = process.env.USE_LOCAL_API === "1" && process.env.VERCEL !== "1";
/**
 * DRAFT_SERVICES=1 (local only, ignored on Vercel): also list services the API offers that the
 * published ENS records do not name yet, marked "not on ENS". For trying a new service before it
 * is published; its price and payee then come from the API's own claim, not from ENS.
 */
export const draftServices = process.env.DRAFT_SERVICES === "1" && process.env.VERCEL !== "1";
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
  if (!demoOnly) {
    if (!/^https?:\/\//.test(value)) return null;
    // Local testing: send the call to the local API (API_URL) instead of the hosted one that ENS names.
    // The hosted API refuses uploads over 4.5 MB, and local runs should hit local code anyway.
    if (useLocalApi) {
      try {
        if (new URL(value).pathname === path) return `${apiUrl}${path}`;
      } catch {
        return null;
      }
    }
    return value;
  }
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
    /** Which analysis runs behind the name: "gcms", "doseresponse" or "txexplain". */
    kind?: string;
    /** mode "text": no files, the service takes {"input": {...}} with these fields. */
    input?: {
      mode?: "demo" | "upload" | "text";
      min_files: number;
      max_files: number;
      fields?: Record<string, { required?: boolean; description?: string; enum?: string[]; example?: string }> | null;
    };
    endpoints?: { run: string; reports: string; run_from_urls?: string; run_input?: string };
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

export async function readText(name: string, key: string): Promise<string | null> {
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
  const raw: { name: string; records: Records; onEns: boolean }[] =
    ens.length > 0
      ? ens.map((entry) => ({ ...entry, onEns: true }))
      : (draft ?? (await fromApi())).map((entry) => ({ ...entry, onEns: false }));
  if (draftServices && ens.length > 0) {
    const named = new Set(raw.map((entry) => entry.name));
    for (const entry of await fromApi()) {
      if (!named.has(entry.name)) raw.push({ ...entry, onEns: false });
    }
  }

  const services = await Promise.all(
    raw.map(async ({ name, records, onEns }): Promise<ServiceEntry> => {
      const label = name.split(".")[0];
      const path = `/services/${label}`;
      const [manifest, reports] = await Promise.all([
        getJson<ServiceEntry["manifest"]>(serviceEndpoint(records["agent-endpoint[web]"], path)),
        getJson<{ stats: { runs: number; last_run_at: string | null } }>(
          serviceEndpoint(records[`${RECORD_PREFIX}.reports`], `${path}/reports`),
        ),
      ]);
      const codeOnEns = records[`${RECORD_PREFIX}.code`];
      const address = onEns ? await readAddress(name) : manifest?.payment?.pay_to ?? null;
      const payTo = manifest?.payment?.pay_to;
      return {
        address,
        price: records[`${RECORD_PREFIX}.price`] || null,
        payment: parseJson<ServiceEntry["payment"]>(records[`${RECORD_PREFIX}.payment`]),
        payeeMismatch: Boolean(payTo && address && payTo.toLowerCase() !== address.toLowerCase()),
        name,
        label,
        onEns,
        records,
        manifest,
        trackRecord: reports?.stats ?? null,
        codeMatchesEns:
          onEns && manifest?.code_sha256 && codeOnEns
            ? manifest.code_sha256 === codeOnEns
            : null,
      };
    }),
  );
  return { parent: parentName, chain: ensChain.name, source, demoOnly, services };
}

/**
 * The one text record the buyer agent writes on its own name. The ENS owner granted only
 * this key to the agent's address on the resolver (Enhanced Access Control), so the
 * resolver rejects any other write from the agent's key.
 */
export const LAST_PURCHASE_KEY = `${RECORD_PREFIX}.last-purchase`;

const setTextAbi = parseAbi(["function setText(bytes name, string key, string value)"]);

export interface Purchase {
  /** ENS name of the service that was paid. */
  service: string;
  /** e.g. "0.50 USDC", as in the service's price record. */
  amount: string;
  /** x402 settlement transaction. */
  tx: `0x${string}`;
  /** CAIP-2 network of the payment. */
  network?: string;
}

/**
 * After a settled x402 payment, the buyer agent writes it to its own ENS name, signed with
 * its own key (AGENT_PRIVATE_KEY; it needs a little Sepolia ETH for gas). Off unless
 * AGENT_ENS_UPDATES=1. Never throws, so a failed record write cannot fail a paid run.
 * Returns the Sepolia transaction hash, or null when skipped or failed.
 */
export async function recordPurchaseOnEns(
  purchase: Purchase,
  /** A user's own agent: its name and key. The house agent (AGENT_PRIVATE_KEY) by default. */
  payer?: { name: string; account: PrivateKeyAccount | null },
): Promise<`0x${string}` | null> {
  if (process.env.AGENT_ENS_UPDATES !== "1") return null;
  const rawKey = (process.env.AGENT_PRIVATE_KEY || "").trim();
  if (!payer && !rawKey) return null;
  try {
    const account = payer
      ? payer.account
      : privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`);
    if (!account) return null;
    const name = normalize(payer?.name ?? `${process.env.AGENT_LABEL || "concierge"}.${parentName}`);
    // A user's agent has its own resolver, which lets its key set only this record.
    const resolver = await ensClient.getEnsResolver({ name });
    const wallet = createWalletClient({
      account,
      chain: ensChain,
      transport: http(process.env.RPC_URL || undefined, { timeout: 10_000, retryCount: 0 }),
    });
    const value = JSON.stringify({
      service: purchase.service,
      amount: purchase.amount,
      network: purchase.network ?? "eip155:84532",
      tx: purchase.tx,
      at: new Date().toISOString(),
    });
    return await wallet.writeContract({
      address: resolver,
      abi: setTextAbi,
      functionName: "setText",
      args: [toHex(packetToBytes(name)), LAST_PURCHASE_KEY, value],
    });
  } catch (err) {
    console.warn("ENS purchase record not written:", err instanceof Error ? err.message.split("\n")[0] : err);
    return null;
  }
}
