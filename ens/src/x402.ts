/**
 * x402 buyer (protocol v2, "exact" scheme, EIP-3009) for the CLI and MCP server.
 *
 * With AGENT_PRIVATE_KEY set, this process is a paying agent: when a service
 * answers 402, it checks the request against the service's ENS records (addr,
 * price, payment network and token) and its own cap, then signs a USDC
 * authorization. The facilitator settles it; the agent pays no gas.
 */
import { parseUnits, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: `0x${string}`;
  payTo: `0x${string}`;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string };
}

export interface PaymentRequired {
  x402Version: number;
  resource?: { url: string; description?: string; serviceName?: string };
  accepts: PaymentRequirements[];
}

/** What ENS says about how a service wants to be paid. */
export interface EnsPayment {
  address: string | null;
  price: string | null;
  network?: string;
  token?: string;
  decimals?: number;
}

const CHAIN_IDS: Record<string, number> = { "eip155:84532": 84532, "eip155:8453": 8453 };

const raw = (process.env.AGENT_PRIVATE_KEY ?? "").trim().replace(/^["']|["']$/g, "");
const account = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
export const agentAddress = account?.address ?? null;
export const maxPerRun = process.env.AGENT_MAX_PER_RUN || "2.00";
const MAX_PER_RUN = maxPerRun;

export const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64");
export function decode<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, "base64").toString()) as T;
  } catch {
    return null;
  }
}

/** The payment option that matches ENS and the cap, or an error saying why not. */
export function choosePayment(required: PaymentRequired, ens: EnsPayment, name: string): PaymentRequirements {
  if (!ens.address || !ens.price || !ens.token) {
    throw new Error(`${name} has no addr, price or payment record on ENS; refusing to pay.`);
  }
  const price = parseUnits(ens.price.split(" ")[0], ens.decimals ?? 6);
  const cap = parseUnits(MAX_PER_RUN, 6);
  const reasons: string[] = [];
  for (const o of required.accepts ?? []) {
    if (o.scheme !== "exact" || !CHAIN_IDS[o.network]) { reasons.push(`unsupported ${o.scheme}/${o.network}`); continue; }
    if (ens.network && o.network !== ens.network) { reasons.push(`network ${o.network} ≠ ENS ${ens.network}`); continue; }
    if (o.asset.toLowerCase() !== ens.token.toLowerCase()) { reasons.push("token differs from ENS"); continue; }
    if (o.payTo.toLowerCase() !== ens.address.toLowerCase()) { reasons.push(`payTo ${o.payTo} ≠ ENS addr ${ens.address}`); continue; }
    if (BigInt(o.amount) !== price) { reasons.push(`amount differs from ENS price ${ens.price}`); continue; }
    if (BigInt(o.amount) > cap) { reasons.push(`above the cap of ${MAX_PER_RUN} USDC`); continue; }
    return o;
  }
  throw new Error(`Refusing to pay ${name}: ${reasons.join("; ") || "no payment options"}.`);
}

/** Sign the payment; returns the PAYMENT-SIGNATURE header value. */
export async function signPayment(required: PaymentRequired, o: PaymentRequirements): Promise<string> {
  if (!account) throw new Error("AGENT_PRIVATE_KEY is not set, so this agent cannot pay.");
  const now = Math.floor(Date.now() / 1000);
  const auth = {
    from: account.address,
    to: o.payTo,
    value: BigInt(o.amount),
    validAfter: BigInt(now - 600),
    validBefore: BigInt(now + (o.maxTimeoutSeconds || 300)),
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await account.signTypedData({
    domain: {
      name: o.extra?.name ?? "USDC",
      version: o.extra?.version ?? "2",
      chainId: CHAIN_IDS[o.network],
      verifyingContract: o.asset,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: auth,
  });
  return encode({
    x402Version: 2,
    resource: required.resource,
    accepted: o,
    payload: {
      signature,
      authorization: {
        ...auth,
        value: auth.value.toString(),
        validAfter: auth.validAfter.toString(),
        validBefore: auth.validBefore.toString(),
      },
    },
  });
}
