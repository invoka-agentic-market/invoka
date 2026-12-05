/**
 * The buyer agent's x402 client (protocol v2, "exact" scheme, EIP-3009).
 *
 * The agent has its own key (AGENT_PRIVATE_KEY, server-side only) and its own
 * ENS name. With USER_AGENTS=1 a user can have their own agent (lib/buyer.ts);
 * choosePayment and signPayment then take that agent's limit and key. When a service answers 402,
 * the agent runs its four checks (lib/trust.ts): the name resolves, the running code hash is the
 * one on ENS, the 402 terms (payee, token, chain, price) are the ENS records, and the price is
 * within its cap. Only then does it sign a USDC authorization.
 * The x402 facilitator settles it on chain; the agent never pays gas.
 */
import { createPublicClient, formatUnits, http, toHex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { draftServices, RECORD_PREFIX, type ServiceEntry } from "@/lib/ens";
import { checkBeforePaying, PaymentRefused, type TrustInput, type TrustResult } from "@/lib/trust";
import { houseAgent } from "@/lib/buyer";

export const X402_VERSION = 2;
export { PaymentRefused, type TrustResult } from "@/lib/trust";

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

const house = houseAgent();

/** The house agent (AGENT_PRIVATE_KEY). Per-user agents come from getAgentFor in buyer.ts. */
export const agent = {
  enabled: Boolean(house.account),
  address: house.address,
  name: house.name,
  /** Largest single payment the agent may make, in USDC. */
  maxPerRun: house.maxPerRun,
};

/** The paying agent, as choosePayment needs it. */
export interface Payer {
  name: string;
  maxPerRun: string;
}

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

/** An agent's USDC balance (the house agent's by default) on the payment network the service asks for. */
export async function agentBalance(
  token: `0x${string}`,
  network = "eip155:84532",
  address: `0x${string}` | null = house.address,
): Promise<string | null> {
  const chain = chains[network];
  if (!address || !chain) return null;
  try {
    const client = createPublicClient({ chain, transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined) });
    const units = await client.readContract({
      address: token,
      abi: erc20BalanceAbi,
      functionName: "balanceOf",
      args: [address],
    });
    return formatUnits(units, DECIMALS);
  } catch {
    return null;
  }
}

/** The checklist inputs for a service found by lib/ens.ts. */
export function trustInput(required: PaymentRequired | null, service: ServiceEntry, payer: Payer = agent): TrustInput {
  return {
    name: service.name,
    onEns: service.onEns,
    ens: {
      address: service.address,
      price: service.price,
      network: service.payment?.network ?? null,
      token: service.payment?.token ?? null,
      decimals: service.payment?.decimals ?? DECIMALS,
      symbol: service.payment?.symbol ?? null,
      code: service.records[`${RECORD_PREFIX}.code`] ?? null,
    },
    runningCode: service.manifest?.code_sha256 ?? null,
    request: required,
    maxPerRun: payer.maxPerRun,
    networks: Object.keys(chains),
    allowDraft: draftServices,
    // Market services (lib/market/ens.ts) carry codeStatus: their code hash is the seller's declaration.
    thirdParty: "codeStatus" in service,
  };
}

/**
 * The agent's four checks before paying (lib/trust.ts): the name resolves, the running code is
 * the code on ENS, the 402 terms are the ENS terms, and the price is within the cap. This is where
 * ENS makes the payment safe: the service cannot ask to be paid somewhere, something or for code
 * its name does not commit to.
 */
export function checkPayment(required: PaymentRequired | null, service: ServiceEntry, payer: Payer = agent): TrustResult {
  return checkBeforePaying(trustInput(required, service, payer));
}

/** The payment option that passes every check, or PaymentRefused naming each failed check. */
export function choosePayment(required: PaymentRequired, service: ServiceEntry, payer: Payer = agent): PaymentRequirements {
  const trust = checkPayment(required, service, payer);
  if (!trust.ok || !trust.option) throw new PaymentRefused(trust);
  return trust.option;
}

/**
 * Sign an EIP-3009 TransferWithAuthorization and return the PAYMENT-SIGNATURE header value.
 * Signs with the house agent's key unless another agent's account is given.
 */
export async function signPayment(
  required: PaymentRequired,
  option: PaymentRequirements,
  account: PrivateKeyAccount | null = house.account,
): Promise<string> {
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
