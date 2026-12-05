/**
 * Dry run first, then send. Every on-chain step is planned as a list of transactions,
 * simulated in order with eth_simulateV1, and checked against a snapshot of the
 * records it must not change. Only `--send` broadcasts, and it re-simulates the
 * remaining steps before every transaction, then reads everything back.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { formatEther, formatGwei, getAddress, type Address, type Hex, type TransactionReceipt, type WalletClient } from "viem";
import { SEPOLIA_V2, chain, explorerTx, publicClient } from "./config.js";
import { decodeResolved, readLabel, resolveCalldata, revertReason, type ProfileRead } from "./v2.js";

export type Signer = "owner" | "agent" | "registrar" | "user" | "stranger";

export interface Step {
  title: string;
  signer: Signer;
  to: Address;
  data: Hex;
  value?: bigint;
  /** Simulated only, never sent: proves what would happen (e.g. a write that must revert). */
  probe?: "ok" | "revert";
}

/** A record read through the Universal Resolver, or any other view call shown as a string. */
export type Read =
  | { name: string; read: ProfileRead }
  | { name: string; label: string; to: Address; data: Hex; decode: (result: Hex) => string };

export const readKey = (r: Read): string => ("read" in r ? readLabel(r.read) : r.label);

export interface Signers {
  owner: Address;
  agent: Address;
  /** The server's registrar hot wallet for <label>.agents.<parent> (user-agents.ts). */
  registrar?: Address;
  /** A user wallet that owns an agent name. */
  user?: Address;
  /** Any other address, for probes that must revert. */
  stranger?: Address;
}

function signerAddress(from: Signers, signer: Signer): Address {
  const address = from[signer];
  if (!address) throw new Error(`No ${signer} address for this plan.`);
  return address;
}

interface SimResult {
  steps: { ok: boolean; gas: bigint; reason: string; logs: { address: Address; topics: Hex[]; data: Hex }[] }[];
  values: string[];
}

/**
 * Run the steps in order in one simulated block, then the reads in the resulting state.
 * Probes run last, after the reads, so a probe that succeeds never shows up as a change.
 */
export async function simulate(steps: Step[], from: Signers, reads: Read[] = []): Promise<SimResult> {
  const ur = getAddress(SEPOLIA_V2.universalResolver);
  const real = steps.filter((s) => !s.probe);
  const probes = steps.filter((s) => s.probe);
  const tx = (s: Step) => ({ account: signerAddress(from, s.signer), to: s.to, data: s.data, value: s.value ?? 0n });
  const calls = [
    ...real.map(tx),
    ...reads.map((r) =>
      "read" in r
        ? { account: from.owner, to: ur, data: resolveCalldata(r.name, r.read) }
        : { account: from.owner, to: r.to, data: r.data },
    ),
    ...probes.map(tx),
  ];
  const [block] = await publicClient.simulateBlocks({ blocks: [{ calls }] });
  const results = block.calls as unknown as { status: string; data: Hex; gasUsed: bigint; logs?: SimResult["steps"][number]["logs"] }[];
  const stepResult = (c: (typeof results)[number]) => ({
    ok: c.status === "success",
    gas: c.gasUsed,
    reason: c.status === "success" ? "" : revertReason(c.data),
    logs: c.logs ?? [],
  });
  const realResults = results.slice(0, real.length).map(stepResult);
  const probeResults = results.slice(real.length + reads.length).map(stepResult);
  let [ri, pi] = [0, 0];
  return {
    steps: steps.map((s) => (s.probe ? probeResults[pi++] : realResults[ri++])),
    values: results.slice(real.length, real.length + reads.length).map((c, i) => {
      if (c.status !== "success") return "";
      const r = reads[i];
      try {
        return "read" in r ? decodeResolved(r.read, c.data) : r.decode(c.data);
      } catch {
        return "";
      }
    }),
  };
}

export interface Change {
  name: string;
  key: string;
  before: string;
  after: string;
}

/** Compare two read results. Changes to keys not in `allowed` fail the plan. */
export function diff(reads: Read[], before: string[], after: string[], allowed: (c: Change) => boolean) {
  const added: Change[] = [];
  const updated: Change[] = [];
  const forbidden: Change[] = [];
  reads.forEach((r, i) => {
    if (before[i] === after[i]) return;
    const c = { name: r.name, key: readKey(r), before: before[i], after: after[i] };
    if (!allowed(c)) forbidden.push(c);
    else (c.before ? updated : added).push(c);
  });
  return { added, updated, forbidden, unchanged: reads.filter((_, i) => before[i] !== "" && before[i] === after[i]).length };
}

const short = (v: string, n = 96) => (v.length > n ? `${v.slice(0, n)}…` : v);

export interface Plan {
  title: string;
  steps: Step[];
  reads: Read[];
  /** Which record changes this plan is meant to make. */
  allowed: (c: Change) => boolean;
  /** Extra checks on the simulated or real state, after the steps. */
  check?: (values: Map<string, string>) => string[];
}

const valueMap = (reads: Read[], values: string[]) =>
  new Map(reads.map((r, i) => [`${r.name} ${readKey(r)}`, values[i]]));

/** Print the plan and its simulated effect. Returns false if anything is off. */
export async function dryRun(plan: Plan, from: Signers): Promise<boolean> {
  const before = await simulate([], from, plan.reads);
  const sim = await simulate(plan.steps, from, plan.reads);
  const sent = plan.steps.filter((s) => !s.probe);
  console.log(`\n== ${plan.title}: ${sent.length} transaction(s) on ${chain.name}`);
  let ok = true;
  plan.steps.forEach((s, i) => {
    const r = sim.steps[i];
    const expected = s.probe ?? "ok";
    const good = (r.ok ? "ok" : "revert") === expected;
    ok &&= good;
    const tag = s.probe ? `probe as ${s.signer}, expect ${expected}` : `${s.signer} ${from[s.signer]}`;
    console.log(
      `  ${good ? "✓" : "✗"} ${s.title} [${tag}] → ${r.ok ? `ok, gas ${r.gas}` : r.reason}` +
        (s.value ? `, value ${s.value} wei` : ""),
    );
  });
  const gas = sim.steps.reduce((sum, r, i) => (plan.steps[i].probe ? sum : sum + r.gas), 0n);
  if (gas > 0n) {
    const price = await publicClient.getGasPrice();
    console.log(`  gas ≈ ${gas} in total ≈ ${formatEther(gas * price)} ETH at ${formatGwei(price)} gwei`);
  }
  const d = diff(plan.reads, before.values, sim.values, plan.allowed);
  for (const c of d.added) console.log(`  + ${c.name}  ${c.key} = ${short(c.after)}`);
  for (const c of d.updated) console.log(`  ~ ${c.name}  ${c.key}: ${short(c.before, 40)} → ${short(c.after)}`);
  for (const c of d.forbidden) console.log(`  ✗ NOT ALLOWED ${c.name}  ${c.key}: ${short(c.before, 40)} → ${short(c.after, 40)}`);
  console.log(`  = ${d.unchanged} existing record(s) unchanged`);
  const problems = plan.check?.(valueMap(plan.reads, sim.values)) ?? [];
  for (const p of problems) console.log(`  ✗ ${p}`);
  return ok && d.forbidden.length === 0 && problems.length === 0;
}

// ---------------------------------------------------------------- deployment log

const LOG_FILE = "deployments/sepolia.json";

export interface Deployment {
  chainId: number;
  parent: string;
  subregistry?: Address;
  erc8004?: { registry: Address; agents: Record<string, number> };
  delegations?: { account: Address; key: string; tx: string }[];
  /** <label>.agents.<parent>: per-user buyer agents (user-agents.ts). */
  userAgents?: {
    namespace: string;
    registry: Address;
    registrar: Address;
    agents: Record<string, { owner: Address; agent: Address; resolver: Address }>;
  };
  /** <label>.market.<parent>: third-party services (market.ts). */
  market?: {
    namespace: string;
    registry: Address;
    resolver: Address;
    registrar: Address;
    sellers: Record<string, { owner: Address; payee: Address; resolver: Address }>;
  };
  txs: { at: string; step: string; hash: string; url: string; block: string; status: string }[];
}

export function loadDeployment(parent: string): Deployment {
  if (!existsSync(LOG_FILE)) return { chainId: chain.id, parent, txs: [] };
  const d = JSON.parse(readFileSync(LOG_FILE, "utf8")) as Deployment;
  // One log per parent name: never mix another parent's registry, agent ids or transactions.
  if (d.parent !== parent) {
    throw new Error(`${LOG_FILE} belongs to ${d.parent}, not ${parent}. Move it aside (e.g. deployments/sepolia-${d.parent.split(".")[0]}.json) to start a log for ${parent}.`);
  }
  return d;
}

/** Log one transaction sent outside a plan (setup-resolver, publish-records). */
export function logTx(parent: string, step: string, hash: string, block: bigint, status: string): void {
  const d = loadDeployment(parent);
  d.txs.push({ at: new Date().toISOString(), step, hash, url: explorerTx(hash), block: block.toString(), status });
  saveDeployment(d);
}

export function saveDeployment(d: Deployment): void {
  mkdirSync("deployments", { recursive: true });
  writeFileSync(LOG_FILE, `${JSON.stringify(d, null, 2)}\n`);
}

/**
 * Send the plan's transactions in order. Before each one the remaining steps are
 * simulated again; after the last one every read is compared with the simulation.
 */
export async function send(
  plan: Plan,
  from: Signers,
  wallets: Partial<Record<Signer, WalletClient>>,
  deployment: Deployment,
  onReceipt?: (step: Step, receipt: TransactionReceipt) => void,
): Promise<boolean> {
  const steps = plan.steps.filter((s) => !s.probe);
  const expected = await simulate(steps, from, plan.reads);
  for (let i = 0; i < steps.length; i++) {
    const again = await simulate(steps.slice(i), from);
    const bad = again.steps.findIndex((r) => !r.ok);
    if (bad >= 0) {
      console.log(`✗ stopped before "${steps[i + bad].title}": ${again.steps[bad].reason}`);
      return false;
    }
    const s = steps[i];
    const wallet = wallets[s.signer];
    if (!wallet?.account) throw new Error(`No ${s.signer} wallet configured.`);
    const hash = await wallet.sendTransaction({ account: wallet.account, chain, to: s.to, data: s.data, value: s.value ?? 0n });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    deployment.txs.push({
      at: new Date().toISOString(),
      step: `${plan.title}: ${s.title}`,
      hash,
      url: explorerTx(hash),
      block: receipt.blockNumber.toString(),
      status: receipt.status,
    });
    if (receipt.status === "success") onReceipt?.(s, receipt);
    saveDeployment(deployment);
    console.log(`  ${receipt.status === "success" ? "✓" : "✗"} ${s.title}: ${explorerTx(hash)}`);
    if (receipt.status !== "success") return false;
  }
  const now = await simulate([], from, plan.reads);
  const mismatched = plan.reads.filter((_, i) => now.values[i] !== expected.values[i]);
  for (const r of mismatched) console.log(`  ✗ read-back differs from the plan: ${r.name} ${readKey(r)}`);
  const problems = plan.check?.(valueMap(plan.reads, now.values)) ?? [];
  for (const p of problems) console.log(`  ✗ ${p}`);
  const good = mismatched.length === 0 && problems.length === 0;
  console.log(good ? "  ✓ read back: every record matches the plan" : "  ✗ read back failed");
  return good;
}
