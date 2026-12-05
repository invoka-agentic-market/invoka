/**
 * Which buyer agent pays for a signed-in user. Server-only.
 *
 * - The house agent (AGENT_PRIVATE_KEY, <AGENT_LABEL>.<parent>): pays for everyone without their
 *   own agent. Exactly today's behaviour.
 * - With USER_AGENTS=1, a user who created an agent (POST /api/agents) gets their own:
 *   <label>.agents.<parent>, with its own key and wallet. Its spending limit is the
 *   xyz.invoka.max-per-run record on its name (the user owns that record), never above
 *   USER_AGENT_MAX_CAP.
 */
import { formatUnits, parseUnits, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { parentName } from "@/lib/ens";
import { NAMESPACE, readAgentEns } from "@/lib/user-agents/ens";
import { decryptKey, keysConfigured, loadAgentRecord, storageMode, type AgentRecord } from "@/lib/user-agents/store";

export interface BuyerAgent {
  kind: "house" | "user";
  name: string;
  address: `0x${string}` | null;
  /** Signs payments, swaps and the agent's ENS record. Null when the house agent has no key. */
  account: PrivateKeyAccount | null;
  /** Largest single payment, in USDC. */
  maxPerRun: string;
  /** The wallet that owns a user agent. */
  owner?: `0x${string}`;
}

export const userAgentsEnabled = () => process.env.USER_AGENTS === "1";

/** USER_AGENTS=1 and everything it needs is configured. */
export const userAgentsReady = () =>
  userAgentsEnabled() && keysConfigured() && storageMode() !== null && Boolean((process.env.ENS_REGISTRAR_KEY || "").trim());

let house: BuyerAgent | undefined;
export function houseAgent(): BuyerAgent {
  if (!house) {
    const raw = (process.env.AGENT_PRIVATE_KEY || "").trim();
    let account: PrivateKeyAccount | null = null;
    try {
      account = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
    } catch {
      account = null;
    }
    house = {
      kind: "house",
      name: `${process.env.AGENT_LABEL || "concierge"}.${parentName}`,
      address: account?.address ?? null,
      account,
      maxPerRun: process.env.AGENT_MAX_PER_RUN || "2.00",
    };
  }
  return house;
}

/** Highest limit a user agent may have, whatever its ENS record says. */
const userCap = () => process.env.USER_AGENT_MAX_CAP || "2.00";

/** The lower of the ENS record and the cap; the stored choice when the record is missing or invalid. */
export function effectiveMaxPerRun(ensValue: string | null, stored: string, cap = userCap()): string {
  const parse = (v: string | null) => {
    if (!v || !/^\s*[0-9]+(\.[0-9]{1,6})?\s*$/.test(v)) return null;
    return parseUnits(v.trim(), 6);
  };
  const capUnits = parse(cap) ?? parseUnits("2", 6);
  const chosen = parse(ensValue) ?? parse(stored) ?? capUnits;
  const units = chosen < capUnits ? chosen : capUnits;
  // Exact (never rounded up), with at least two decimals: "0.5" → "0.50", "0.125" stays "0.125".
  const [whole, frac = ""] = formatUnits(units, 6).split(".");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

// Ready agents, per server instance: the name and key never change once registered.
const readyCache = new Map<string, { record: AgentRecord; account: PrivateKeyAccount }>();

export interface UserAgentState {
  record: AgentRecord;
  /** True once the name is registered to the owner on ENS. */
  ready: boolean;
  /** The name resolves to the agent's address. */
  nameVerified: boolean;
  maxPerRun: string;
  lastPurchase: string | null;
}

/** The user's own agent (ready or not), or null when they have none or the feature is off. */
export async function userAgentState(wallet: string | null): Promise<UserAgentState | null> {
  if (!wallet || !userAgentsEnabled() || storageMode() === null) return null;
  const stored = await loadAgentRecord(wallet);
  if (!stored) return null;
  // The name is the label under the current namespace: a record created under an earlier parent
  // name (e.g. lab1.agents.labagents.eth) still stores that full name, but ENS is read here.
  const record = { ...stored, name: `${stored.label}.${NAMESPACE}` };
  const ens = await readAgentEns(record.label);
  const ready = Boolean(ens.owner && ens.owner.toLowerCase() === record.owner.toLowerCase());
  return {
    record,
    ready,
    nameVerified: Boolean(ens.address && ens.address.toLowerCase() === record.address.toLowerCase()),
    maxPerRun: effectiveMaxPerRun(ens.maxPerRun, record.maxPerRun),
    lastPurchase: ens.lastPurchase,
  };
}

/** The account of a user agent (decrypted in memory only). */
export function userAgentAccount(record: AgentRecord): PrivateKeyAccount {
  const account = privateKeyToAccount(decryptKey(record));
  if (account.address.toLowerCase() !== record.address.toLowerCase()) throw new Error("The agent key does not match its address.");
  return account;
}

/**
 * The agent that pays for this session: the user's own agent once it is registered on ENS, else
 * the house agent (also while the user's agent is still being created). Throws when the user's
 * agent exists but cannot be read (storage, ENS or key problem): a run then fails instead of
 * silently paying with another wallet than the one the user expects.
 */
export async function getAgentFor(sessionAddress: string | null): Promise<BuyerAgent> {
  if (!sessionAddress || !userAgentsEnabled()) return houseAgent();
  const wallet = sessionAddress.toLowerCase();
  const cached = readyCache.get(wallet);
  const state = await userAgentState(wallet);
  if (!state || !state.ready) return houseAgent();
  const account = cached?.account ?? userAgentAccount(state.record);
  readyCache.set(wallet, { record: state.record, account });
  return {
    kind: "user",
    name: state.record.name,
    address: account.address,
    account,
    maxPerRun: state.maxPerRun,
    owner: state.record.owner,
  };
}

export const userAgentName = (label: string) => `${label}.${NAMESPACE}`;
