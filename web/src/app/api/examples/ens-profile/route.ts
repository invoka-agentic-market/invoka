/**
 * Example third-party seller: "ens-profile", a tiny paid x402 endpoint for the market demo.
 *
 * It is NOT part of Invoka's own services: it pays a different wallet (EXAMPLE_SELLER_PAYEE) and is
 * listed like any outside seller, as <label>.market.<parent>. Given an ENS name, it returns the
 * name's address and main profile records, as JSON with a short markdown summary.
 *
 *   POST {"input": "vitalik.eth"}                       → 402 + PAYMENT-REQUIRED (x402 v2, USDC, Base Sepolia)
 *   POST {"input": "vitalik.eth"} + PAYMENT-SIGNATURE   → verify (facilitator), look up, settle, 200 + PAYMENT-RESPONSE
 *   GET                                                 → what it is and what it costs (free)
 *
 * Env: EXAMPLE_SELLER_PAYEE (required; an address, no key needed), EXAMPLE_SELLER_PRICE (default 0.05),
 * X402_FACILITATOR_URL (default https://x402.org/facilitator), MAINNET_RPC_URL (optional).
 * Nonces are claimed in memory per instance; the EIP-3009 nonce makes a second settlement fail anyway,
 * and nothing is returned before settlement succeeds.
 */
import { NextRequest, NextResponse } from "next/server";
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize } from "viem/ens";
import { PAYMENT, formatPrice, priceUnits } from "@/lib/market/listing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const KEYS = ["description", "url", "avatar", "com.twitter", "com.github", "org.telegram", "com.discord"];
const facilitator = () => (process.env.X402_FACILITATOR_URL || "https://x402.org/facilitator").replace(/\/+$/, "");
const claimed = new Set<string>();

function config(): { payee: `0x${string}`; units: bigint } | null {
  const payee = (process.env.EXAMPLE_SELLER_PAYEE || "").trim();
  const units = priceUnits(process.env.EXAMPLE_SELLER_PRICE || "0.05");
  if (!isAddress(payee, { strict: false }) || !units) return null;
  return { payee: getAddress(payee), units };
}

function requirements(c: NonNullable<ReturnType<typeof config>>) {
  return {
    scheme: "exact",
    network: PAYMENT.network,
    amount: c.units.toString(),
    asset: PAYMENT.token,
    payTo: c.payee,
    maxTimeoutSeconds: 300,
    extra: { name: "USDC", version: "2" },
  };
}

const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");

function paymentRequired(request: NextRequest, c: NonNullable<ReturnType<typeof config>>, error?: string) {
  const body = {
    x402Version: 2,
    ...(error ? { error } : {}),
    resource: {
      url: request.nextUrl.origin + request.nextUrl.pathname,
      description: `ENS profile lookup: ${formatPrice(c.units)} USDC per call`,
      mimeType: "application/json",
    },
    accepts: [requirements(c)],
  };
  return NextResponse.json(body, { status: 402, headers: { "PAYMENT-REQUIRED": encode(body) } });
}

async function facilitatorCall(path: "verify" | "settle", paymentPayload: unknown, paymentRequirements: unknown) {
  const res = await fetch(`${facilitator()}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }),
    signal: AbortSignal.timeout(45_000),
  });
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

async function lookup(name: string) {
  const clients = [
    { chain: "mainnet", client: createPublicClient({ chain: mainnet, transport: http(process.env.MAINNET_RPC_URL || undefined, { timeout: 8000 }) }) },
    { chain: "sepolia", client: createPublicClient({ chain: sepolia, transport: http(process.env.RPC_URL || undefined, { timeout: 8000 }) }) },
  ];
  for (const { chain, client } of clients) {
    const [address, ...texts] = await Promise.all([
      client.getEnsAddress({ name }).catch(() => null),
      ...KEYS.map((key) => client.getEnsText({ name, key }).catch(() => null)),
    ]);
    const records = Object.fromEntries(KEYS.map((k, i) => [k, texts[i]]).filter(([, v]) => v));
    if (address || Object.keys(records).length) return { chain, address: address ?? null, records };
  }
  return { chain: null, address: null, records: {} as Record<string, string> };
}

export async function GET(): Promise<NextResponse> {
  const c = config();
  return NextResponse.json({
    name: "ens-profile",
    description: "Look up an ENS name: its address and main profile records (mainnet, then Sepolia).",
    input: { input: "an ENS name, e.g. vitalik.eth" },
    price: c ? `${formatPrice(c.units)} USDC` : null,
    payee: c?.payee ?? null,
    network: PAYMENT.network,
    ready: Boolean(c),
  });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const c = config();
  if (!c) return NextResponse.json({ error: "This example seller is not configured (EXAMPLE_SELLER_PAYEE)." }, { status: 503 });
  const body = (await request.json().catch(() => null)) as { input?: unknown } | null;
  const raw = typeof body?.input === "string" ? body.input : typeof (body?.input as { name?: unknown })?.name === "string" ? (body!.input as { name: string }).name : "";

  const header = request.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired(request, c);

  // Check the signed payment against what we asked for, before anything else.
  const req = requirements(c);
  let payload: { x402Version?: number; accepted?: Record<string, string>; payload?: { authorization?: Record<string, string> } };
  try {
    payload = JSON.parse(Buffer.from(header, "base64").toString());
  } catch {
    return paymentRequired(request, c, "PAYMENT-SIGNATURE is not base64 JSON.");
  }
  const accepted = payload.accepted ?? {};
  const auth = payload.payload?.authorization ?? {};
  for (const key of ["scheme", "network", "asset", "payTo", "amount"] as const) {
    if (String(accepted[key] ?? "").toLowerCase() !== String(req[key]).toLowerCase()) return paymentRequired(request, c, `The payment does not match (${key}).`);
  }
  const value = /^[0-9]+$/.test(String(auth.value ?? "")) ? BigInt(auth.value) : BigInt(0);
  if (payload.x402Version !== 2 || String(auth.to ?? "").toLowerCase() !== c.payee.toLowerCase() || value < c.units) {
    return paymentRequired(request, c, "The authorization does not pay this seller the price.");
  }
  const nonce = String(auth.nonce ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(nonce) || claimed.has(nonce)) return paymentRequired(request, c, "This payment was already used.");

  let name: string;
  try {
    name = normalize(raw.trim().toLowerCase());
    if (!name.includes(".") || name.length > 255) throw new Error();
  } catch {
    return NextResponse.json({ error: "Send an ENS name as input, e.g. {\"input\": \"vitalik.eth\"}. Nothing was charged." }, { status: 400 });
  }

  claimed.add(nonce);
  try {
    const verified = await facilitatorCall("verify", payload, req);
    if (!verified.isValid) {
      claimed.delete(nonce);
      return paymentRequired(request, c, `Payment rejected by the facilitator: ${verified.invalidReason ?? "invalid"}.`);
    }
    const profile = await lookup(name);
    const settled = await facilitatorCall("settle", payload, req);
    if (!settled.success) {
      claimed.delete(nonce);
      return paymentRequired(request, c, `Payment could not be settled: ${settled.errorReason ?? "failed"}.`);
    }
    const lines = [
      `**${name}**${profile.chain ? ` (${profile.chain})` : ""}`,
      profile.address ? `- address: \`${profile.address}\`` : "- no address record",
      ...Object.entries(profile.records).map(([k, v]) => `- ${k}: ${v}`),
    ];
    if (!profile.chain) lines.push("", "Not found on mainnet or Sepolia.");
    const settlement = { success: true, transaction: settled.transaction, network: settled.network ?? PAYMENT.network, payer: settled.payer };
    return NextResponse.json(
      { name, ...profile, markdown: lines.join("\n"), seller: "ens-profile (example third-party seller)" },
      { headers: { "PAYMENT-RESPONSE": encode(settlement) } },
    );
  } catch (err) {
    claimed.delete(nonce);
    return NextResponse.json({ error: `The lookup failed; nothing was settled. ${err instanceof Error ? err.message.split("\n")[0] : ""}` }, { status: 502 });
  }
}
