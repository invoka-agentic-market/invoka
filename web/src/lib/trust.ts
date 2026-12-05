/**
 * The buyer agent's checklist before it signs an x402 payment. It is the same in every path that
 * pays: the web app (/api/run), the CLI and MCP server (ens/src/discovery.ts) and A2A
 * (ens/src/a2a.ts). Two identical copies exist, web/src/lib/trust.ts and ens/src/trust.ts, because
 * the two packages build separately; web/scripts/trust.test.mjs fails when they differ.
 *
 * 1. The ENS name resolves: it has an addr record (who gets paid), a price and a payment record.
 * 2. The code hash on ENS (xyz.invoka.code) equals the hash the service reports for the code it
 *    is running now.
 * 3. The 402 terms (price, payee, network, token) equal the ENS records.
 * 4. The price is within the agent's per-run cap.
 *
 * Any failed check means the agent does not sign. Every check is evaluated, so a refusal names each
 * problem, with the ENS value and the service's value side by side.
 */
import { formatUnits, parseUnits } from "viem";

export interface PaymentOption {
  scheme: string;
  network: string;
  amount: string;
  asset: `0x${string}`;
  payTo: `0x${string}`;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string };
}

export interface PaymentRequest {
  x402Version: number;
  accepts: PaymentOption[];
}

/** What the service's ENS name says. */
export interface EnsTerms {
  /** The addr record: the wallet that gets paid. */
  address: string | null;
  /** xyz.invoka.price, e.g. "0.50 USDC". */
  price: string | null;
  /** From xyz.invoka.payment. */
  network?: string | null;
  token?: string | null;
  decimals?: number | null;
  symbol?: string | null;
  /** xyz.invoka.code: SHA-256 of the analysis code the name commits to. */
  code: string | null;
}

export interface TrustInput {
  name: string;
  /** False when the name is not published on ENS (a local draft). */
  onEns: boolean;
  ens: EnsTerms;
  /** The hash the service reports for the code it runs now (its manifest's code_sha256). */
  runningCode: string | null;
  /** The service's 402 answer. */
  request: PaymentRequest | null;
  /** The agent's largest single payment, in the payment token. */
  maxPerRun: string;
  /** CAIP-2 networks this agent can sign for. */
  networks: string[];
  /** Local testing only (DRAFT_SERVICES=1): accept a service that is not on ENS yet. */
  allowDraft?: boolean;
  /**
   * A third-party service listed by an outside seller. Invoka cannot hash a seller's running code,
   * so a published hash is the seller's declaration: check 2 passes unless the service itself
   * reports a different hash. Terms and cap are checked exactly as for first-party services.
   */
  thirdParty?: boolean;
}

export type CheckId = "name" | "code" | "terms" | "cap";

/** One value that differs: what ENS says, and what the service says or does. */
export interface Mismatch {
  field: string;
  ens: string;
  service: string;
}

export interface TrustCheck {
  id: CheckId;
  title: string;
  ok: boolean;
  detail: string;
  mismatches: Mismatch[];
}

export interface TrustResult {
  name: string;
  ok: boolean;
  checks: TrustCheck[];
  /** The payment option to sign; null when the agent refuses. */
  option: PaymentOption | null;
  /** One sentence for logs, errors and MCP clients; null when every check passed. */
  reason: string | null;
}

export const X402_VERSION = 2;

export const CHECK_TITLES: Record<CheckId, string> = {
  name: "ENS name resolves",
  code: "Running code matches ENS",
  terms: "Payment terms match ENS",
  cap: "Within the agent's cap",
};

/** Thrown by the paying paths when a check fails. Carries the whole checklist. */
export class PaymentRefused extends Error {
  readonly trust: TrustResult;
  constructor(trust: TrustResult) {
    super(trust.reason ?? `The agent refused to pay ${trust.name}.`);
    this.name = "PaymentRefused";
    this.trust = trust;
  }
}

const short = (hash: string) => (hash.length > 20 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash);
const same = (a?: string | null, b?: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

function units(value: string, decimals: number): bigint | null {
  try {
    return parseUnits(value.trim().split(/\s+/)[0], decimals);
  } catch {
    return null;
  }
}

/** "500000" units → "0.50 USDC" (at least two decimals, never rounded). */
function money(amount: bigint, decimals: number, symbol: string): string {
  const [whole, frac = ""] = formatUnits(amount, decimals).split(".");
  return `${whole}.${frac.padEnd(2, "0")} ${symbol}`;
}

function optionMismatches(o: PaymentOption, input: TrustInput, price: bigint | null, decimals: number, symbol: string): Mismatch[] {
  const { ens } = input;
  const out: Mismatch[] = [];
  if (o.scheme !== "exact") out.push({ field: "scheme", ens: "exact", service: String(o.scheme) });
  if (ens.network && o.network !== ens.network) {
    out.push({ field: "network", ens: ens.network, service: String(o.network) });
  } else if (!input.networks.includes(o.network)) {
    out.push({ field: "network", ens: ens.network || input.networks.join(", "), service: `${o.network} (not supported)` });
  }
  if (!same(o.asset, ens.token)) out.push({ field: "token", ens: ens.token ?? "none", service: String(o.asset) });
  if (!same(o.payTo, ens.address)) out.push({ field: "payee", ens: ens.address ?? "none", service: String(o.payTo) });
  let amount: bigint | null = null;
  try {
    amount = BigInt(o.amount);
  } catch {
    amount = null;
  }
  if (amount === null || price === null || amount !== price) {
    out.push({
      field: "price",
      ens: price === null ? ens.price ?? "none" : money(price, decimals, symbol),
      service: amount === null ? String(o.amount) : money(amount, decimals, symbol),
    });
  }
  return out;
}

/** Run the four checks. Pure: every input is passed in, so it is the same in every path. */
export function checkBeforePaying(input: TrustInput): TrustResult {
  const { ens, name } = input;
  const decimals = ens.decimals ?? 6;
  const symbol = ens.symbol || (ens.price?.trim().split(/\s+/)[1] ?? "USDC");
  const price = ens.price ? units(ens.price, decimals) : null;

  // 1. The name resolves to a payee, a price and a payment token.
  const nameCheck: TrustCheck = { id: "name", title: CHECK_TITLES.name, ok: true, detail: "", mismatches: [] };
  if (!input.onEns && !input.allowDraft) {
    nameCheck.mismatches.push({ field: "ENS name", ens: "not published", service: name });
  } else {
    if (!ens.address) nameCheck.mismatches.push({ field: "addr record", ens: "none", service: "—" });
    if (!ens.price) nameCheck.mismatches.push({ field: "xyz.invoka.price", ens: "none", service: "—" });
    if (!ens.token) nameCheck.mismatches.push({ field: "xyz.invoka.payment", ens: "none", service: "—" });
  }
  nameCheck.ok = nameCheck.mismatches.length === 0;
  nameCheck.detail = !nameCheck.ok
    ? `${name} does not give the agent a payee, price and token to check against.`
    : input.onEns
      ? `${name} → pays ${ens.address}, ${ens.price}`
      : `${name} is a local draft (DRAFT_SERVICES=1): its terms come from the service, not from ENS.`;

  // 2. The code the service runs is the code its name commits to.
  const codeCheck: TrustCheck = { id: "code", title: CHECK_TITLES.code, ok: false, detail: "", mismatches: [] };
  if (input.thirdParty && !(ens.code && input.runningCode && !same(ens.code, input.runningCode))) {
    codeCheck.ok = true;
    codeCheck.detail = ens.code
      ? `declared by the seller: sha256 ${short(ens.code)} (a third party's running code cannot be verified)`
      : "third-party service: the seller published no code hash, so there is nothing to verify";
  } else if (!ens.code) {
    codeCheck.mismatches.push({ field: "code hash", ens: "none published", service: input.runningCode ?? "none reported" });
    codeCheck.detail = `${name} publishes no code hash on ENS, so the agent cannot tell what it would pay for.`;
  } else if (!input.runningCode) {
    codeCheck.mismatches.push({ field: "code hash", ens: ens.code, service: "none reported" });
    codeCheck.detail = "The service does not report the hash of the code it runs.";
  } else if (!same(ens.code, input.runningCode)) {
    codeCheck.mismatches.push({ field: "code hash", ens: ens.code, service: input.runningCode });
    codeCheck.detail = "The service runs different code from the code its ENS name commits to.";
  } else {
    codeCheck.ok = true;
    codeCheck.detail = `sha256 ${short(ens.code)} on ENS and in the running service`;
  }

  // 3. The 402 asks for exactly what ENS says: price, payee, network, token.
  const termsCheck: TrustCheck = { id: "terms", title: CHECK_TITLES.terms, ok: false, detail: "", mismatches: [] };
  let chosen: PaymentOption | null = null;
  let closest: PaymentOption | null = null;
  const options = input.request?.accepts ?? [];
  if (!input.request) {
    termsCheck.mismatches.push({ field: "402 answer", ens: "PAYMENT-REQUIRED", service: "none" });
  } else if (input.request.x402Version !== X402_VERSION) {
    termsCheck.mismatches.push({ field: "x402 version", ens: String(X402_VERSION), service: String(input.request.x402Version) });
  } else if (options.length === 0) {
    termsCheck.mismatches.push({ field: "payment options", ens: "at least one", service: "none" });
  } else {
    let best: Mismatch[] | null = null;
    for (const o of options) {
      const m = optionMismatches(o, input, price, decimals, symbol);
      if (m.length === 0) {
        chosen = o;
        best = [];
        break;
      }
      if (!best || m.length < best.length) {
        best = m;
        closest = o;
      }
    }
    termsCheck.mismatches = best ?? [];
  }
  termsCheck.ok = chosen !== null;
  termsCheck.detail = chosen
    ? `${money(BigInt(chosen.amount), decimals, symbol)} to ${chosen.payTo} on ${chosen.network}`
    : "The service asks to be paid differently from what its ENS name says.";

  // 4. The amount the agent would sign is within its cap.
  const capCheck: TrustCheck = { id: "cap", title: CHECK_TITLES.cap, ok: false, detail: "", mismatches: [] };
  const cap = units(input.maxPerRun, decimals);
  const asked = chosen ?? closest ?? options[0] ?? null;
  let amount: bigint | null = null;
  try {
    amount = asked ? BigInt(asked.amount) : null;
  } catch {
    amount = null;
  }
  const capText = cap === null ? input.maxPerRun : money(cap, decimals, symbol);
  if (cap === null) {
    capCheck.mismatches.push({ field: "cap", ens: `≤ ${input.maxPerRun}`, service: "the agent's cap is not a number" });
  } else if (amount === null) {
    capCheck.mismatches.push({ field: "amount", ens: `≤ ${capText}`, service: "nothing to check" });
  } else if (amount > cap) {
    capCheck.mismatches.push({ field: "amount", ens: `≤ ${capText} (agent cap)`, service: money(amount, decimals, symbol) });
  } else {
    capCheck.ok = true;
  }
  capCheck.detail = capCheck.ok
    ? `${money(amount!, decimals, symbol)} ≤ the ${capText} cap`
    : amount !== null && cap !== null
      ? `The service asks ${money(amount, decimals, symbol)}, above the agent's ${capText} cap.`
      : "There is no amount the agent could check against its cap.";

  const checks = [nameCheck, codeCheck, termsCheck, capCheck];
  const failed = checks.filter((c) => !c.ok);
  const reason = failed.length
    ? `The agent refused to pay ${name}: ` +
      failed
        .map((c) =>
          `${c.title.toLowerCase()} failed (` +
          (c.mismatches.map((m) => `${m.field}: ENS ${short(m.ens)}, service ${short(m.service)}`).join("; ") || c.detail) +
          ")",
        )
        .join("; ") +
      ". Nothing was signed."
    : null;
  return { name, ok: failed.length === 0, checks, option: failed.length === 0 ? chosen : null, reason };
}

/** The checklist as plain text, for the CLI and logs. */
export function formatChecklist(result: TrustResult): string {
  const lines = [`Pre-payment checks for ${result.name}:`];
  result.checks.forEach((c, i) => {
    lines.push(`  ${c.ok ? "✓" : "✗"} ${i + 1}. ${c.title}: ${c.detail}`);
    for (const m of c.mismatches) {
      lines.push(`       ${m.field}`);
      lines.push(`         ENS says:     ${m.ens}`);
      lines.push(`         service says: ${m.service}`);
    }
  });
  lines.push(result.ok ? "  → All checks passed: the agent signs the payment." : "  → REFUSED TO PAY. Nothing was signed.");
  return lines.join("\n");
}
