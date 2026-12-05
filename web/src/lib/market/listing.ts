/**
 * Third-party services ("the market"): pure rules, no network. Shared by the API routes, the
 * listing page and the unit tests (web/scripts/market.test.mjs).
 *
 * A seller lists `<label>.<MARKET_LABEL>.<parent>` (default `<label>.market.invoka.eth`). The name is
 * owned by the seller's wallet and carries the same `xyz.invoka.*` record schema as the first-party
 * services. The directory of listed labels is the `xyz.invoka.services` text record on
 * `market.<parent>`, which only the server's registrar key may change (one key, one resolver).
 *
 * The calling convention of a third-party service (what the buyer agent does):
 *   POST <run endpoint>, content-type: application/json, body {"input": <string | object>}
 *   unpaid → 402 with PAYMENT-REQUIRED (x402 v2, "exact", USDC on Base Sepolia)
 *   paid   → 200 JSON (optional "markdown" string field is shown as text), PAYMENT-RESPONSE header
 */
import { getAddress, isAddress } from "viem";

export const RECORD_PREFIX = "xyz.invoka";
export const SERVICES_KEY = `${RECORD_PREFIX}.services`;
/** On the parent: the name of the market namespace, so agents can find it from the parent alone. */
export const MARKET_POINTER_KEY = `${RECORD_PREFIX}.market`;
/** On a listed name: "third-party". */
export const SELLER_KIND_KEY = `${RECORD_PREFIX}.seller`;
/** On a listed name: where the code behind the self-declared hash can be read. */
export const SOURCE_KEY = `${RECORD_PREFIX}.source`;

export const MARKET_LABEL = (process.env.MARKET_LABEL || "market").toLowerCase();

/** USDC on Base Sepolia, as the first-party services publish it. */
export const PAYMENT = {
  protocol: "x402",
  network: "eip155:84532",
  chain: 84532,
  token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`,
  symbol: "USDC",
  decimals: 6,
} as const;

export const MIN_PRICE = "0.01";
export const maxPrice = () => process.env.MARKET_MAX_PRICE || "5.00";
export const maxPerWallet = () => Math.max(1, Number(process.env.MARKET_MAX_PER_WALLET || 3) || 3);

/** Seller listing is on (SELLER_LISTING=1 or on). Discovery of listed services is always on. */
export const sellerListingEnabled = () => ["1", "on", "true"].includes((process.env.SELLER_LISTING || "").toLowerCase());

const RESERVED = new Set([
  "admin", "agent", "agents", "api", "app", "concierge", "ens", "help", "house", "invoka", "labagents", "market",
  "mcp", "official", "owner", "registrar", "root", "security", "service", "services", "support", "system", "www",
]);
/** Prefixes of first-party service families: a seller cannot look like one. */
const RESERVED_PREFIXES = ["gcms", "ld50", "lc50", "invoka", "explain-tx"];

/** Why a label cannot be used (null when it is well formed). */
export function labelProblem(label: unknown): string | null {
  if (typeof label !== "string") return "Pick a name.";
  if (label.length < 3 || label.length > 32) return "Use 3 to 32 characters.";
  if (!/^[a-z0-9-]+$/.test(label)) return "Use only lowercase letters, digits and hyphens.";
  if (label.startsWith("-") || label.endsWith("-") || label.includes("--")) return "Hyphens cannot start, end or repeat.";
  if (RESERVED.has(label) || RESERVED_PREFIXES.some((p) => label.startsWith(p))) return "That name is reserved.";
  return null;
}

/** "0.5" → 500000n (6 decimals); null when not a plain decimal with at most 6 decimals. */
export function priceUnits(price: string): bigint | null {
  const m = /^\s*([0-9]+)(?:\.([0-9]{1,6}))?\s*$/.exec(price);
  if (!m) return null;
  return BigInt(m[1]) * BigInt(1_000_000) + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/** 500000n → "0.50" (at least two decimals, never rounded). */
export function formatPrice(units: bigint): string {
  const whole = units / BigInt(1_000_000);
  const frac = (units % BigInt(1_000_000)).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${frac}`;
}

export interface ListingInput {
  label: unknown;
  description: unknown;
  price: unknown;
  payee?: unknown;
  endpoint: unknown;
  mcp?: unknown;
  a2a?: unknown;
  code?: unknown;
  source?: unknown;
}

export interface Listing {
  label: string;
  description: string;
  /** e.g. "0.10" */
  price: string;
  priceUnits: string;
  payee: `0x${string}`;
  endpoint: string;
  mcp: string | null;
  a2a: string | null;
  /** sha256 hex (64 chars, lowercase, no 0x), self-declared by the seller. */
  code: string | null;
  source: string | null;
}

/** Hosts a listing may never point at, whatever DNS says. */
function blockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || isPrivateIp(h);
}

/** Loopback, private, link-local, CGNAT, unspecified and metadata ranges (IPv4 and IPv6). */
export function isPrivateIp(ip: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.replace(/^::ffff:/i, ""));
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (!v6.includes(":")) return false;
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

/**
 * An endpoint URL a seller may publish: https, no credentials, no fragment, a public host.
 * `allowLocal` (local development only) also accepts http://localhost and 127.0.0.1.
 */
export function urlProblem(value: unknown, what: string, allowLocal = false): string | null {
  if (typeof value !== "string" || !value.trim()) return `Enter the ${what}.`;
  if (value.length > 300) return `The ${what} is too long (300 characters at most).`;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return `The ${what} is not a valid URL.`;
  }
  const local = allowLocal && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return `The ${what} must use https.`;
  if (url.username || url.password) return `The ${what} cannot contain a user name or password.`;
  if (url.hash) return `The ${what} cannot contain a #fragment.`;
  if (!local && blockedHost(url.hostname)) return `The ${what} must be on a public host.`;
  return null;
}

/**
 * Check what a seller typed. `wallet` is the signed-in seller (the default payee).
 * Returns the problems (field → message) or the normalized listing.
 */
export function validateListing(
  input: ListingInput,
  wallet: string,
  opts: { allowLocal?: boolean } = {},
): { listing: Listing; problems: null } | { listing: null; problems: Record<string, string> } {
  const p: Record<string, string> = {};
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const label = str(input.label).toLowerCase();
  const labelErr = labelProblem(label);
  if (labelErr) p.label = labelErr;

  const description = str(input.description).replace(/\s+/g, " ");
  if (description.length < 10) p.description = "Describe the service in at least 10 characters.";
  else if (description.length > 280) p.description = "Keep the description under 280 characters.";

  const units = priceUnits(str(input.price));
  const min = priceUnits(MIN_PRICE)!;
  const max = priceUnits(maxPrice()) ?? priceUnits("5.00")!;
  if (units === null) p.price = "Enter a price in USDC, e.g. 0.10.";
  else if (units < min || units > max) p.price = `The price must be between ${MIN_PRICE} and ${formatPrice(max)} USDC.`;

  const payeeRaw = str(input.payee) || wallet;
  if (!isAddress(payeeRaw, { strict: false })) p.payee = "The payee must be an Ethereum address.";

  const endpointErr = urlProblem(input.endpoint, "endpoint URL", opts.allowLocal);
  if (endpointErr) p.endpoint = endpointErr;
  const optionalUrl = (key: "mcp" | "a2a" | "source", what: string) => {
    if (!str(input[key])) return null;
    const err = urlProblem(input[key], what, opts.allowLocal);
    if (err) p[key] = err;
    return err ? null : str(input[key]);
  };
  const mcp = optionalUrl("mcp", "MCP endpoint");
  const a2a = optionalUrl("a2a", "A2A agent card URL");
  const source = optionalUrl("source", "source URL");

  let code: string | null = str(input.code).toLowerCase().replace(/^0x/, "") || null;
  if (code && !/^[0-9a-f]{64}$/.test(code)) {
    p.code = "The code hash must be a SHA-256 in hex (64 characters).";
    code = null;
  }

  if (Object.keys(p).length) return { listing: null, problems: p };
  return {
    problems: null,
    listing: {
      label,
      description,
      price: formatPrice(units!),
      priceUnits: units!.toString(),
      payee: getAddress(payeeRaw),
      endpoint: str(input.endpoint),
      mcp,
      a2a,
      code,
      source,
    },
  };
}

export interface X402Option {
  scheme?: string;
  network?: string;
  amount?: string;
  asset?: string;
  payTo?: string;
  maxTimeoutSeconds?: number;
  extra?: { name?: string; version?: string };
}

export interface X402Required {
  x402Version?: number;
  accepts?: X402Option[];
  resource?: { url?: string; description?: string };
  error?: string;
}

/**
 * Does the endpoint's 402 ask for exactly what the listing will publish? The buyer agent makes the
 * same check before every payment (lib/x402.ts choosePayment), so a mismatch here would only list a
 * service no agent will ever pay.
 */
export function paymentProblems(required: X402Required | null, listing: Pick<Listing, "priceUnits" | "payee">): string[] {
  if (!required || typeof required !== "object") return ["The endpoint answered 402 without a readable PAYMENT-REQUIRED header (base64 JSON)."];
  if (required.x402Version !== 2) return [`The endpoint speaks x402 version ${required.x402Version ?? "?"}; version 2 is required.`];
  const options = Array.isArray(required.accepts) ? required.accepts : [];
  if (options.length === 0) return ["The 402 lists no payment options (accepts is empty)."];
  const reasons: string[] = [];
  for (const o of options) {
    const r: string[] = [];
    if (o.scheme !== "exact") r.push(`scheme is ${o.scheme}, not exact`);
    if (o.network !== PAYMENT.network) r.push(`network is ${o.network}, not ${PAYMENT.network} (Base Sepolia)`);
    if ((o.asset || "").toLowerCase() !== PAYMENT.token.toLowerCase()) r.push(`asset is ${o.asset}, not USDC ${PAYMENT.token}`);
    if ((o.payTo || "").toLowerCase() !== listing.payee.toLowerCase()) r.push(`payTo is ${o.payTo}, not the payee ${listing.payee}`);
    if (String(o.amount ?? "") !== listing.priceUnits) {
      const asked = /^[0-9]+$/.test(String(o.amount ?? "")) ? `${formatPrice(BigInt(o.amount!))} USDC` : String(o.amount);
      r.push(`amount is ${asked}, not ${formatPrice(BigInt(listing.priceUnits))} USDC`);
    }
    if (r.length === 0) return [];
    reasons.push(r.join(", "));
  }
  return [`No payment option matches the listing: ${reasons.join(" | ")}.`];
}

/** The text records a listed name gets (same keys as first-party services, plus seller and source). */
export function sellerRecords(listing: Listing, marketName: string): Record<string, string> {
  const name = `${listing.label}.${marketName}`;
  const agentContext =
    `${listing.description} Third-party service listed on ${marketName}. ` +
    `Call: POST JSON {"input": ...} to ${listing.endpoint}. ` +
    `Price: ${listing.price} USDC per call, paid with x402 (network ${PAYMENT.network}) to this ENS name's address: ` +
    "read the PAYMENT-REQUIRED header of the 402 reply, retry with PAYMENT-SIGNATURE." +
    (listing.code ? " The code hash is declared by the seller, not verified by Invoka." : "");
  return {
    description: listing.description,
    url: listing.source || listing.endpoint,
    "agent-context": agentContext,
    "agent-endpoint[web]": listing.endpoint,
    ...(listing.mcp ? { "agent-endpoint[mcp]": listing.mcp } : {}),
    ...(listing.a2a ? { "agent-endpoint[a2a]": listing.a2a } : {}),
    [`${RECORD_PREFIX}.service`]: JSON.stringify({ v: 1, input: "json", files: "0", run: listing.endpoint, name }),
    ...(listing.code ? { [`${RECORD_PREFIX}.code`]: listing.code } : {}),
    ...(listing.source ? { [SOURCE_KEY]: listing.source } : {}),
    [`${RECORD_PREFIX}.price`]: `${listing.price} ${PAYMENT.symbol}`,
    [`${RECORD_PREFIX}.payment`]: JSON.stringify(PAYMENT),
    [SELLER_KIND_KEY]: "third-party",
  };
}

// ---------------------------------------------------------------- the roster (comma list of labels)

export const parseRoster = (value: string | null | undefined): string[] =>
  Array.from(new Set((value || "").split(",").map((l) => l.trim().toLowerCase()).filter((l) => labelProblem(l) === null)));

export const addToRoster = (value: string | null | undefined, label: string): string =>
  [...parseRoster(value).filter((l) => l !== label), label].join(",");

export const removeFromRoster = (value: string | null | undefined, label: string): string =>
  parseRoster(value).filter((l) => l !== label).join(",");

/** The run URL of a listed name, from its `xyz.invoka.service` record. */
export function runEndpoint(serviceRecord: string | null | undefined): string | null {
  try {
    const run = (JSON.parse(serviceRecord || "") as { run?: unknown }).run;
    return typeof run === "string" && urlProblem(run, "run URL", true) === null ? run : null;
  } catch {
    return null;
  }
}
