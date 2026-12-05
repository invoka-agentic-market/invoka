/**
 * Where each user's agent lives: one JSON record per wallet, holding the agent's key encrypted
 * with AES-256-GCM under AGENT_KEYS_SECRET. Server-only.
 *
 * - On Vercel (a connected Blob store, BLOB_STORE_ID, or BLOB_READ_WRITE_TOKEN): the app's private Blob store,
 *   invoka-agents/<environment>/<wallet>.json.
 * - Locally without Blob: web/.user-agents/<wallet>.json (git-ignored, mode 600).
 *
 * The key is decrypted only in memory, to sign a payment, a record write or a withdrawal. It is
 * never logged and never returned by an API.
 */
import { get, put } from "@vercel/blob";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const ENVIRONMENT = process.env.VERCEL_ENV === "production" ? "production" : "preview";
const LOCAL_DIR = path.join(process.cwd(), ".user-agents");

/**
 * The record as stored, written once when the agent is created (before any transaction), so the
 * key is never lost. Whether the agent is ready is read from ENS: its name is registered to the
 * owner. `key` is the encrypted private key.
 */
export interface AgentRecord {
  version: 1;
  owner: `0x${string}`;
  label: string;
  name: string;
  address: `0x${string}`;
  maxPerRun: string;
  createdAt: string;
  key: { iv: string; tag: string; data: string };
}

export const storageMode = (): "blob" | "local" | null => {
  // A read-write token, or (on Vercel) the connected store's id with Vercel's OIDC token, which
  // @vercel/blob picks up by itself when no token is passed.
  if (BLOB_TOKEN || (process.env.VERCEL === "1" && process.env.BLOB_STORE_ID)) return "blob";
  // Vercel's file system is read-only: without Blob there is nowhere safe to keep keys.
  return process.env.VERCEL === "1" ? null : "local";
};

/** 32-byte AES key from AGENT_KEYS_SECRET (HKDF-SHA256), or null when the secret is missing or short. */
function aesKey(): Buffer | null {
  const secret = (process.env.AGENT_KEYS_SECRET || "").trim();
  if (secret.length < 32) return null;
  return Buffer.from(hkdfSync("sha256", secret, "invoka-user-agents", "agent-key-v1", 32));
}

export const keysConfigured = () => aesKey() !== null;

/** The ciphertext is bound to the owner and the agent address (GCM additional data). */
const aad = (owner: string, address: string) => Buffer.from(`${owner.toLowerCase()}:${address.toLowerCase()}`);

export function encryptKey(privateKey: `0x${string}`, owner: string, address: string): AgentRecord["key"] {
  const key = aesKey();
  if (!key) throw new Error("AGENT_KEYS_SECRET is not set (at least 32 characters).");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(owner, address));
  const data = Buffer.concat([cipher.update(privateKey.slice(2), "hex"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function decryptKey(record: AgentRecord): `0x${string}` {
  const key = aesKey();
  if (!key) throw new Error("AGENT_KEYS_SECRET is not set.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.key.iv, "base64"));
  decipher.setAAD(aad(record.owner, record.address));
  decipher.setAuthTag(Buffer.from(record.key.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(record.key.data, "base64")), decipher.final()]);
  return `0x${plain.toString("hex")}`;
}

const isWallet = (w: string) => /^0x[0-9a-f]{40}$/.test(w);
const blobPath = (wallet: string) => `invoka-agents/${ENVIRONMENT}/${wallet}.json`;
const localPath = (wallet: string) => path.join(LOCAL_DIR, `${wallet}.json`);

export async function loadAgentRecord(wallet: string): Promise<AgentRecord | null> {
  const w = wallet.toLowerCase();
  if (!isWallet(w)) return null;
  const mode = storageMode();
  if (mode === "blob") {
    const found = await get(blobPath(w), { access: "private", token: BLOB_TOKEN });
    if (!found || found.statusCode !== 200) return null;
    return (await new Response(found.stream).json()) as AgentRecord;
  }
  if (mode === "local") {
    try {
      return JSON.parse(await readFile(localPath(w), "utf8")) as AgentRecord;
    } catch {
      return null;
    }
  }
  return null;
}

/** Save the record. `create` refuses to replace an existing one (one agent per wallet). */
export async function saveAgentRecord(record: AgentRecord, create = false): Promise<void> {
  const w = record.owner.toLowerCase();
  if (!isWallet(w)) throw new Error("Invalid wallet.");
  const body = JSON.stringify(record);
  const mode = storageMode();
  if (mode === "blob") {
    await put(blobPath(w), body, {
      access: "private",
      token: BLOB_TOKEN,
      addRandomSuffix: false,
      allowOverwrite: !create,
      contentType: "application/json",
      cacheControlMaxAge: 60,
    });
    return;
  }
  if (mode === "local") {
    await mkdir(LOCAL_DIR, { recursive: true, mode: 0o700 });
    await writeFile(localPath(w), body, { mode: 0o600, flag: create ? "wx" : "w" });
    return;
  }
  throw new Error("No storage for agent keys (connect a Blob store: BLOB_STORE_ID, or set BLOB_READ_WRITE_TOKEN).");
}
