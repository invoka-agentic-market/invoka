/**
 * The buyer agent's x402 client (protocol v2, "exact" scheme, EIP-3009).
 *
 * The agent has its own key (AGENT_PRIVATE_KEY, server-side only) and its own
 * ENS name. When a service answers 402, the agent checks the request against
 * what the service's ENS records say (who gets paid, which token, which chain,
 * what price) and against its spending cap, then signs a USDC authorization.
 * The x402 facilitator settles it on chain; the agent never pays gas.
 */
import { createPublicClient, formatUnits, http, parseUnits, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { parentName, type ServiceEntry } from "@/lib/ens";

export const X402_VERSION = 2;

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
  error?: string;
  resource?: { url: string; description?: string; serviceName?: string };
  accepts: PaymentRequirements[];
}

export interface Settlement {
  success: boolean;
  payer?: string;
  transaction?: string;
  network?: string;
  amount?: string;
}

const rawKey = (process.env.AGENT_PRIVATE_KEY || "").trim();
const account = rawKey ? privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex) : null;

export const agent = {
  enabled: Boolean(account),
  address: account?.address ?? null,
  name: `${process.env.AGENT_LABEL || "concierge"}.${parentName}`,
  /** Largest single payment the agent may make, in USDC. */
  maxPerRun: process.env.AGENT_MAX_PER_RUN || "2.00",
};

const DECIMALS = 6;
const erc20BalanceAbi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

const chains: Record<string, typeof baseSepolia> = { "eip155:84532": baseSepolia };

export const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64");
export function decode<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, "base64").toString()) as T;
  } catch {
    return null;
  }
}

export const explorerTx = (network: string | undefined, tx: string) =>
  network === "eip155:84532" ? `https://sepolia.basescan.org/tx/${tx}` : `https://sepolia.etherscan.io/tx/${tx}`;

/** The agent's USDC balance on the payment network the service asks for. */
export async function agentBalance(token: `0x${string}`, network = "eip155:84532"): Promise<string | null> {
  const chain = chains[network];
  if (!account || !chain) return null;
  try {
    const client = createPublicClient({ chain, transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined) });
    const units = await client.readContract({
      address: token,
      abi: erc20BalanceAbi,
      functionName: "balanceOf",
      args: [account.address],
    });
    return formatUnits(units, DECIMALS);
  } catch {
    return null;
  }
}

/**
 * Pick the payment option that matches the service's ENS records, or explain
 * why the agent refuses to pay. This is where ENS makes the payment safe: the
 * service cannot ask to be paid somewhere its name does not point to.
 */
export function choosePayment(required: PaymentRequired, service: ServiceEntry): PaymentRequirements {
  if (required.x402Version !== X402_VERSION) throw new Error(`Unsupported x402 version ${required.x402Version}.`);
  const ensPay = service.payment;
  const ensAddr = service.address?.toLowerCase();
  if (!ensPay || !service.price || !ensAddr) {
    throw new Error(`${service.name} has no price, payment or address on ENS, so the agent will not pay it.`);
  }
  const price = parseUnits(service.price.split(" ")[0], ensPay.decimals);
  const cap = parseUnits(agent.maxPerRun, DECIMALS);
  const reasons: string[] = [];
  for (const option of required.accepts ?? []) {
    if (option.scheme !== "exact") { reasons.push(`scheme ${option.scheme}`); continue; }
    if (ensPay.network && option.network !== ensPay.network) { reasons.push(`network ${option.network} ≠ ENS ${ensPay.network}`); continue; }
    if (!chains[option.network]) { reasons.push(`unsupported network ${option.network}`); continue; }
    if (option.asset.toLowerCase() !== ensPay.token.toLowerCase()) { reasons.push("token differs from ENS"); continue; }
    if (option.payTo.toLowerCase() !== ensAddr) { reasons.push(`pays ${option.payTo}, but ENS addr is ${service.address}`); continue; }
    if (BigInt(option.amount) !== price) { reasons.push(`asks ${formatUnits(BigInt(option.amount), DECIMALS)}, ENS price is ${service.price}`); continue; }
    if (BigInt(option.amount) > cap) { reasons.push(`price above the agent's cap of ${agent.maxPerRun} USDC`); continue; }
    return option;
  }
  throw new Error(`The agent refused to pay ${service.name}: ${reasons.join("; ") || "no payment options"}.`);
}

/** Sign an EIP-3009 TransferWithAuthorization and return the PAYMENT-SIGNATURE header value. */
export async function signPayment(required: PaymentRequired, option: PaymentRequirements): Promise<string> {
  if (!account) throw new Error("The buyer agent has no key (set AGENT_PRIVATE_KEY in web/.env).");
  const chain = chains[option.network];
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: option.payTo,
    value: BigInt(option.amount),
    validAfter: BigInt(now - 600),
    validBefore: BigInt(now + (option.maxTimeoutSeconds || 300)),
    nonce: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const signature = await account.signTypedData({
    domain: {
      name: option.extra?.name ?? "USDC",
      version: option.extra?.version ?? "2",
      chainId: chain.id,
      verifyingContract: option.asset,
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
    message: authorization,
  });
  return encode({
    x402Version: X402_VERSION,
    resource: required.resource,
    accepted: option,
    payload: {
      signature,
      authorization: {
        ...authorization,
        value: authorization.value.toString(),
        validAfter: authorization.validAfter.toString(),
        validBefore: authorization.validBefore.toString(),
      },
    },
  });
}
