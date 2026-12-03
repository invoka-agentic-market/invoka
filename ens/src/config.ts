import { existsSync } from "node:fs";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";

if (existsSync(".env")) process.loadEnvFile(".env");

/** Prefix of our own text record keys. Keep in sync with api/app/services.py. */
export const RECORD_PREFIX = "xyz.invoka";
export const SERVICES_KEY = `${RECORD_PREFIX}.services`;
export const SERVICE_KEY = `${RECORD_PREFIX}.service`;
export const CODE_KEY = `${RECORD_PREFIX}.code`;
export const REPORTS_KEY = `${RECORD_PREFIX}.reports`;
export const PRICE_KEY = `${RECORD_PREFIX}.price`;
export const PAYMENT_KEY = `${RECORD_PREFIX}.payment`;

export const SERVICE_RECORD_KEYS = [
  "description",
  "url",
  "agent-context",
  "agent-endpoint[mcp]",
  "agent-endpoint[web]",
  SERVICE_KEY,
  CODE_KEY,
  REPORTS_KEY,
  PRICE_KEY,
  PAYMENT_KEY,
] as const;

export const chain = process.env.ENS_CHAIN === "mainnet" ? mainnet : sepolia;
export const defaultParent = (process.env.ENS_PARENT_NAME ?? "invoka.eth").toLowerCase();
export const apiUrl = (process.env.API_URL ?? "http://localhost:8000").replace(/\/+$/, "");

export const publicClient = createPublicClient({
  chain,
  transport: http(process.env.RPC_URL || undefined),
});

export function walletClient() {
  const raw = (process.env.PRIVATE_KEY ?? "").trim().replace(/^["']|["']$/g, "");
  if (!raw) throw new Error("PRIVATE_KEY is not set (needed for writes). See .env.example.");
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("PRIVATE_KEY must be 64 hex characters (with or without 0x).");
  }
  const account = privateKeyToAccount(key);
  return createWalletClient({ account, chain, transport: http(process.env.RPC_URL || undefined) });
}

export function explorerTx(hash: string): string {
  return `${chain.blockExplorers?.default.url ?? "https://sepolia.etherscan.io"}/tx/${hash}`;
}

/** ENSv2 contracts on Sepolia (https://docs.ens.domains/learn/deployments). */
export const SEPOLIA_V2 = {
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
} as const;
