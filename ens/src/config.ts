import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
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
  "agent-endpoint[a2a]",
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

function privateKey(name: string, fallbackEnvFile?: string): Hex {
  let raw = (process.env[name] ?? "").trim();
  // The buyer agent's key lives with the web app; read only that one variable from its .env.
  if (!raw && fallbackEnvFile && existsSync(fallbackEnvFile)) {
    raw = (parseEnv(readFileSync(fallbackEnvFile, "utf8"))[name] ?? "").trim();
  }
  raw = raw.replace(/^["']|["']$/g, "");
  if (!raw) throw new Error(`${name} is not set (needed for writes). See .env.example.`);
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error(`${name} must be 64 hex characters (with or without 0x).`);
  }
  return key;
}

/** The ENS owner's wallet (owns the parent name and its resolver). */
export function walletClient() {
  const account = privateKeyToAccount(privateKey("PRIVATE_KEY"));
  return createWalletClient({ account, chain, transport: http(process.env.RPC_URL || undefined) });
}

/** The buyer agent's own wallet: AGENT_PRIVATE_KEY here, or the one in ../web/.env. */
export function agentWalletClient() {
  const account = privateKeyToAccount(privateKey("AGENT_PRIVATE_KEY", "../web/.env"));
  return createWalletClient({ account, chain, transport: http(process.env.RPC_URL || undefined) });
}

/**
 * The server's registrar hot wallet for <label>.agents.<parent>: ENS_REGISTRAR_KEY here, or the
 * one in ../web/.env.agents (git-ignored). It may only register names in that namespace.
 */
export function registrarWalletClient() {
  const account = privateKeyToAccount(privateKey("ENS_REGISTRAR_KEY", "../web/.env.agents"));
  return createWalletClient({ account, chain, transport: http(process.env.RPC_URL || undefined) });
}

export function explorerTx(hash: string): string {
  return `${chain.blockExplorers?.default.url ?? "https://sepolia.etherscan.io"}/tx/${hash}`;
}

/**
 * ENSv2 contracts on Sepolia (https://docs.ens.domains/learn/deployments, which pins
 * ensdomains/contracts-v2 contracts/docs/addresses/sepolia.md, deployment of 2026-10-01).
 */
export const SEPOLIA_V2 = {
  rootRegistry: "0xb458d6a3a77919449d03e7a6903c26827c1ec43f",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  verifiableFactory: "0xda70306c98e97ece36f997a21368e53298572991",
  permissionedResolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
  /** The Universal Resolver proxy that viem and the ENS app resolve through. */
  universalResolver: "0xeeeeeeee14d718c2b47d9923deab1335e144eeee",
} as const;

/** ERC-8004 Identity Registry on Ethereum Sepolia (github.com/erc-8004/erc-8004-contracts). */
export const ERC8004_SEPOLIA = {
  identityRegistry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  chainId: 11155111,
} as const;
