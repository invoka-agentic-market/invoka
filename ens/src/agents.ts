/**
 * The agent fleet as real ENSv2 names on Sepolia. Each command prints a dry run
 * (simulated with eth_simulateV1 against the live chain); only `--send` broadcasts.
 *
 *   snapshot       every record of the parent and its agents, plus how each name resolves
 *   subnames       give the parent its own subname registry and register every agent in it
 *   erc8004        register each agent in the ERC-8004 Identity Registry (registration file on-chain)
 *   standards      ENSIP-25 name ↔ ERC-8004 link, ENSIP-31 payment preference, ENSIP-11 Base Sepolia address
 *   delegate       let the buyer agent's own key write one record (Enhanced Access Control)
 *   agent-record   the buyer agent writes its last purchase to its own name, with its own key
 *   verify         end-to-end proof: name → records → endpoints → code hash → identity → payment
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  parseEther,
  parseEventLogs,
  parseUnits,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { baseSepolia } from "viem/chains";
import {
  ALL_ROLES,
  ethRegistryAbi,
  identityRegistryAbi,
  permissionedResolverAbi,
  universalResolverAbi,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "./abis.js";
import {
  CODE_KEY,
  ERC8004_SEPOLIA,
  PAYMENT_KEY,
  PRICE_KEY,
  RECORD_PREFIX,
  REPORTS_KEY,
  SEPOLIA_V2,
  SERVICES_KEY,
  SERVICE_KEY,
  agentWalletClient,
  defaultParent,
  publicClient,
  walletClient,
} from "./config.js";
import { dryRun, loadDeployment, readKey, send, simulate, type Deployment, type Plan, type Read, type Signers, type Step } from "./plan.js";
import {
  AGENT_REGISTRY,
  LAST_PURCHASE_KEY,
  PAYMENT_PREFERENCE_KEY,
  agentRegistrationKey,
  dnsEncode,
  evmCoinType,
  interopAddress,
  parseInteropList,
  predictProxyAddress,
  readLabel,
  readProfile,
  requireSepolia,
  userRegistrySalt,
  type ProfileRead,
} from "./v2.js";

export const AGENTS_KEY = `${RECORD_PREFIX}.agents`;
const ROLE_KEY = `${RECORD_PREFIX}.role`;

/** Where the services get paid: USDC on Base Sepolia, through x402. */
export const BASE_SEPOLIA = 84532;
export const USDC_BASE_SEPOLIA = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const BASE_COIN = evmCoinType(BASE_SEPOLIA);
/** Gas money for the buyer agent's own record writes on Sepolia. */
const AGENT_TOP_UP = parseEther("0.0005");

const ur = getAddress(SEPOLIA_V2.universalResolver);
const ethRegistry = getAddress(SEPOLIA_V2.ethRegistry);
const identityRegistry = getAddress(ERC8004_SEPOLIA.identityRegistry);

const TEXT_KEYS = [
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
  SERVICES_KEY,
  AGENTS_KEY,
  ROLE_KEY,
  LAST_PURCHASE_KEY,
];

// ---------------------------------------------------------------- the fleet, read from chain

export interface Fleet {
  parent: string;
  label: string;
  services: string[];
  agents: string[];
  names: string[];
  /** Owner of the parent name: signs every owner step. */
  owner: Address;
  /** The buyer agent's wallet: the ETH address of the first agent name. */
  agent: Address;
  resolver: Address;
  expiry: bigint;
  addr: Record<string, Address>;
}

const labelOf = (name: string) => name.split(".")[0];

export async function loadFleet(): Promise<Fleet> {
  requireSepolia();
  const parent = defaultParent;
  const label = labelOf(parent);
  if (parent !== `${label}.eth`) throw new Error(`${parent} must be a second-level .eth name.`);
  const registry = { address: ethRegistry, abi: ethRegistryAbi, args: [label] } as const;
  const [servicesRaw, agentsRaw, owner, resolver, expiry] = await Promise.all([
    readProfile(parent, { kind: "text", key: SERVICES_KEY }),
    readProfile(parent, { kind: "text", key: AGENTS_KEY }),
    publicClient.readContract({ ...registry, functionName: "findOwner" }),
    publicClient.readContract({ ...registry, functionName: "getResolver" }),
    publicClient.readContract({ ...registry, functionName: "findExpiry" }),
  ]);
  const names = (v: string) =>
    v.split(",").map((s) => s.trim()).filter(Boolean).map((l) => `${l}.${parent}`);
  const services = names(servicesRaw);
  const agents = names(agentsRaw);
  if (services.length === 0) throw new Error(`${parent} lists no services in ${SERVICES_KEY}.`);
  const all = [...services, ...agents];
  const addrs = await Promise.all(all.map((n) => readProfile(n, { kind: "addr", coinType: 60n })));
  const addr: Record<string, Address> = {};
  all.forEach((n, i) => {
    if (!addrs[i]) throw new Error(`${n} has no ETH address record.`);
    addr[n] = getAddress(addrs[i]);
  });
  return {
    parent,
    label,
    services,
    agents,
    names: all,
    owner: getAddress(owner),
    agent: agents.length ? addr[agents[0]] : getAddress(owner),
    resolver: getAddress(resolver),
    expiry: BigInt(expiry),
    addr,
  };
}

const signers = (f: Fleet): Signers => ({ owner: f.owner, agent: f.agent });

// ---------------------------------------------------------------- reads

/** Every record we know of, for the parent and each agent name. */
export function recordReads(f: Fleet, ids: Record<string, number> = {}): Read[] {
  const out: Read[] = [];
  for (const name of [f.parent, ...f.names]) {
    for (const key of TEXT_KEYS) out.push({ name, read: { kind: "text", key } });
    if (ids[name] !== undefined) out.push({ name, read: { kind: "text", key: agentRegistrationKey(ids[name]) } });
    out.push({ name, read: { kind: "addr", coinType: 60n } });
    out.push({ name, read: { kind: "addr", coinType: BASE_COIN } });
    out.push({ name, read: { kind: "data", key: PAYMENT_PREFERENCE_KEY } });
  }
  return out;
}

/** Where each name resolves from, and who owns it in the subname registry. */
function pathReads(f: Fleet, registry: Address): Read[] {
  const out: Read[] = [
    {
      name: f.parent,
      label: "subregistry",
      to: ethRegistry,
      data: encodeFunctionData({ abi: ethRegistryAbi, functionName: "getSubregistry", args: [f.label] }),
      decode: (d) => {
        const a = decodeFunctionResult({ abi: ethRegistryAbi, functionName: "getSubregistry", data: d });
        return a === zeroAddress ? "" : getAddress(a);
      },
    },
    {
      name: f.parent,
      label: "subregistry parent",
      to: registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "getParent" }),
      decode: (d) => {
        const [parent, label] = decodeFunctionResult({ abi: userRegistryAbi, functionName: "getParent", data: d });
        return parent === zeroAddress ? "" : `${getAddress(parent)} "${label}"`;
      },
    },
  ];
  for (const name of f.names) {
    out.push({
      name,
      label: "resolver",
      to: ur,
      data: encodeFunctionData({ abi: universalResolverAbi, functionName: "findResolver", args: [dnsEncode(name)] }),
      decode: (d) => {
        const [resolver, , offset] = decodeFunctionResult({ abi: universalResolverAbi, functionName: "findResolver", data: d });
        if (resolver === zeroAddress) return "";
        return `${getAddress(resolver)} (${offset === 0n ? "own" : `wildcard from ${suffixAt(name, Number(offset))}`})`;
      },
    });
    out.push({
      name,
      label: "owner",
      to: registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "findOwner", args: [labelOf(name)] }),
      decode: (d) => {
        const a = decodeFunctionResult({ abi: userRegistryAbi, functionName: "findOwner", data: d });
        return a === zeroAddress ? "" : getAddress(a);
      },
    });
  }
  return out;
}

/** The name that starts at a byte offset of its DNS encoding. */
function suffixAt(name: string, offset: number): string {
  const labels = name.split(".");
  let at = 0;
  for (let i = 0; i < labels.length; i++) {
    if (at === offset) return labels.slice(i).join(".");
    at += 1 + Buffer.byteLength(labels[i]);
  }
  return `offset ${offset}`;
}

interface RegistrationFile {
  type: string;
  name: string;
  description: string;
  services: { name: string; endpoint: string; version?: string }[];
  x402Support: boolean;
  active: boolean;
  registrations: { agentId: number; agentRegistry: string }[];
}

export function decodeAgentUri(uri: string): RegistrationFile | null {
  const m = /^data:application\/json;base64,(.+)$/.exec(uri);
  if (!m) return null;
  try {
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as RegistrationFile;
  } catch {
    return null;
  }
}

const summarizeFile = (file: RegistrationFile | null) =>
  file
    ? `name=${file.name} agentId=${file.registrations?.[0]?.agentId} services=${file.services.map((s) => s.name).join("+")}`
    : "";

/** ERC-8004 state of one agent id: registration file, NFT owner, agent wallet. */
function identityReads(name: string, id: number): Read[] {
  const args = [BigInt(id)] as const;
  return [
    {
      name,
      label: `erc8004 #${id}`,
      to: identityRegistry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "tokenURI", args }),
      decode: (d) =>
        summarizeFile(decodeAgentUri(decodeFunctionResult({ abi: identityRegistryAbi, functionName: "tokenURI", data: d }))),
    },
    {
      name,
      label: `erc8004 #${id} owner`,
      to: identityRegistry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "ownerOf", args }),
      decode: (d) => getAddress(decodeFunctionResult({ abi: identityRegistryAbi, functionName: "ownerOf", data: d })),
    },
    {
      name,
      label: `erc8004 #${id} wallet`,
      to: identityRegistry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "getAgentWallet", args }),
      decode: (d) => {
        const a = decodeFunctionResult({ abi: identityRegistryAbi, functionName: "getAgentWallet", data: d });
        return a === zeroAddress ? "" : getAddress(a);
      },
    },
  ];
}

// ---------------------------------------------------------------- running a plan

interface RunOptions {
  send: boolean;
  onReceipt?: (step: Step, receipt: TransactionReceipt, deployment: Deployment) => void;
}

async function run(f: Fleet, plan: Plan, opts: RunOptions): Promise<void> {
  const ok = await dryRun(plan, signers(f));
  const txs = plan.steps.filter((s) => !s.probe);
  if (txs.length === 0) {
    console.log(ok ? "  nothing to send: already done" : "  ✗ checks failed");
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!opts.send) {
    console.log(ok ? "  dry run only: add --send to broadcast" : "  ✗ the dry run failed: fix this before sending");
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!ok) throw new Error("The dry run failed, so nothing was sent.");
  const wallets = {
    owner: txs.some((s) => s.signer === "owner") ? walletClient() : undefined,
    agent: txs.some((s) => s.signer === "agent") ? agentWalletClient() : undefined,
  };
  if (wallets.owner && wallets.owner.account.address !== f.owner) {
    throw new Error(`PRIVATE_KEY is not the owner of ${f.parent} (${f.owner}).`);
  }
  if (wallets.agent && wallets.agent.account.address !== f.agent) {
    throw new Error(`AGENT_PRIVATE_KEY is not the buyer agent (${f.agent}).`);
  }
  const deployment = loadDeployment(f.parent);
  const good = await send(plan, signers(f), wallets, deployment, (s, r) => opts.onReceipt?.(s, r, deployment));
  if (!good) throw new Error("Stopped: the chain does not match the plan (see above).");
}

// ---------------------------------------------------------------- snapshot

export async function snapshot(f: Fleet): Promise<void> {
  const deployment = loadDeployment(f.parent);
  const registry = deployment.subregistry ?? (await predictProxyAddress(f.owner, userRegistrySalt(f.parent)));
  const ids = deployment.erc8004?.agents ?? {};
  const reads = [
    ...recordReads(f, ids),
    ...pathReads(f, registry),
    ...Object.entries(ids).flatMap(([n, id]) => identityReads(n, id)),
  ];
  const { values } = await simulate([], signers(f), reads);
  let last = "";
  reads.forEach((r, i) => {
    if (!values[i]) return;
    if (r.name !== last) console.log(`\n${(last = r.name)}`);
    const v = values[i];
    console.log(`  ${readKey(r).padEnd(34)} ${v.length > 110 ? `${v.slice(0, 110)}…` : v}`);
  });
}

// ---------------------------------------------------------------- subnames

export async function subnames(f: Fleet, opts: RunOptions): Promise<void> {
  const salt = userRegistrySalt(f.parent);
  const registry = await predictProxyAddress(f.owner, salt);
  const deployed = ((await publicClient.getCode({ address: registry })) ?? "0x").length > 2;
  const current = await publicClient.readContract({
    address: ethRegistry,
    abi: ethRegistryAbi,
    functionName: "getSubregistry",
    args: [f.label],
  });
  const steps: Step[] = [];
  if (!deployed) {
    steps.push({
      title: `deploy the subname registry ${registry} (UserRegistry proxy; ${f.owner} gets all roles)`,
      signer: "owner",
      to: getAddress(SEPOLIA_V2.verifiableFactory),
      data: encodeFunctionData({
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [
          getAddress(SEPOLIA_V2.userRegistryImpl),
          salt,
          encodeFunctionData({ abi: userRegistryAbi, functionName: "initialize", args: [[{ account: f.owner, roleBitmap: ALL_ROLES }]] }),
        ],
      }),
    });
  }
  for (const name of f.names) {
    if (deployed) {
      const owner = await publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "findOwner", args: [labelOf(name)] });
      if (owner !== zeroAddress) continue;
    }
    steps.push({
      title: `register ${name}: owner ${f.addr[name]}, resolver ${f.resolver} (unchanged), expires with the parent`,
      signer: "owner",
      to: registry,
      data: encodeFunctionData({
        abi: userRegistryAbi,
        functionName: "register",
        args: [labelOf(name), f.addr[name], zeroAddress, f.resolver, 0n, f.expiry],
      }),
    });
  }
  const parentSet =
    deployed &&
    (await publicClient.readContract({ address: registry, abi: userRegistryAbi, functionName: "getParent" }))[1] === f.label;
  if (!parentSet) {
    steps.push({
      title: `set the registry's parent to ${f.parent}`,
      signer: "owner",
      to: registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "setParent", args: [ethRegistry, f.label] }),
    });
  }
  if (getAddress(current) !== registry) {
    const tokenId = await publicClient.readContract({ address: ethRegistry, abi: ethRegistryAbi, functionName: "findTokenId", args: [f.label] });
    steps.push({
      title: `point ${f.parent} at the subname registry (undo: setSubregistry to 0x0)`,
      signer: "owner",
      to: ethRegistry,
      data: encodeFunctionData({ abi: ethRegistryAbi, functionName: "setSubregistry", args: [tokenId, registry] }),
    });
  }
  const pathKeys = new Set(["subregistry", "subregistry parent", "resolver", "owner"]);
  await run(
    f,
    {
      title: `ENSv2 subnames under ${f.parent}`,
      steps,
      reads: [...recordReads(f), ...pathReads(f, registry)],
      allowed: (c) => pathKeys.has(c.key),
      check: (v) => {
        const problems: string[] = [];
        if (v.get(`${f.parent} subregistry`) !== registry) problems.push(`${f.parent} does not use ${registry}`);
        for (const n of f.names) {
          if (v.get(`${n} resolver`) !== `${f.resolver} (own)`) problems.push(`${n} does not resolve from its own entry`);
          if (v.get(`${n} owner`) !== f.addr[n]) problems.push(`${n} is not owned by ${f.addr[n]}`);
        }
        return problems;
      },
    },
    {
      ...opts,
      onReceipt: (_s, _r, d) => {
        d.subregistry = registry;
      },
    },
  );
}

// ---------------------------------------------------------------- ERC-8004

async function textRecords(name: string, keys: string[]): Promise<Record<string, string>> {
  const values = await Promise.all(keys.map((key) => readProfile(name, { kind: "text", key })));
  return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
}

/**
 * The ERC-8004 registration file, built from the name's ENS records. `planned` stands in
 * for records that are not on chain yet (a dry run of a record change).
 */
export async function registrationFile(
  f: Fleet,
  name: string,
  agentId: number,
  planned: Record<string, string> = {},
): Promise<RegistrationFile> {
  const r = {
    ...(await textRecords(name, ["description", "agent-endpoint[web]", "agent-endpoint[mcp]", "agent-endpoint[a2a]"])),
    ...planned,
  };
  const services: RegistrationFile["services"] = [];
  if (r["agent-endpoint[web]"]) services.push({ name: "web", endpoint: r["agent-endpoint[web]"] });
  if (r["agent-endpoint[mcp]"]) services.push({ name: "MCP", endpoint: r["agent-endpoint[mcp]"] });
  // The ERC-8004 A2A entry points at the agent card; ours speaks A2A 1.0 (and 0.3).
  if (r["agent-endpoint[a2a]"]) services.push({ name: "A2A", endpoint: r["agent-endpoint[a2a]"], version: "1.0" });
  services.push({ name: "ENS", endpoint: name, version: "v1" });
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name,
    description: r.description,
    services,
    x402Support: f.services.includes(name),
    active: true,
    registrations: [{ agentId, agentRegistry: AGENT_REGISTRY }],
  };
}

const toDataUri = (file: RegistrationFile) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`;

function registeredIds(logs: { address: Address; topics: Hex[]; data: Hex }[]): bigint[] {
  return logs.flatMap((log) => {
    if (getAddress(log.address) !== identityRegistry) return [];
    try {
      const e = decodeEventLog({ abi: identityRegistryAbi, eventName: "Registered", topics: log.topics as [Hex, ...Hex[]], data: log.data });
      return [e.args.agentId];
    } catch {
      return [];
    }
  });
}

export async function erc8004(f: Fleet, opts: RunOptions): Promise<void> {
  const known = { ...(loadDeployment(f.parent).erc8004?.agents ?? {}) };
  const todo = f.names.filter((n) => known[n] === undefined);
  // Agent ids are sequential: simulate the registrations to learn the ids they will get.
  const register = (uri: string) => encodeFunctionData({ abi: identityRegistryAbi, functionName: "register", args: [uri] });
  const trial = await simulate(
    todo.map((n) => ({ title: n, signer: "owner" as const, to: identityRegistry, data: register("") })),
    signers(f),
  );
  const ids: Record<string, number> = { ...known };
  todo.forEach((n, i) => {
    const [id] = registeredIds(trial.steps[i].logs);
    if (id === undefined) throw new Error(`Could not predict the agent id of ${n}: ${trial.steps[i].reason}`);
    ids[n] = Number(id);
  });

  const steps: Step[] = [];
  for (const name of f.names) {
    const file = await registrationFile(f, name, ids[name]);
    const uri = toDataUri(file);
    if (todo.includes(name)) {
      steps.push({ title: `register ${name} as agent #${ids[name]} (${uri.length}-byte data: URI)`, signer: "owner", to: identityRegistry, data: register(uri) });
      continue;
    }
    const [current, owner] = await Promise.all([
      publicClient.readContract({ address: identityRegistry, abi: identityRegistryAbi, functionName: "tokenURI", args: [BigInt(ids[name])] }),
      publicClient.readContract({ address: identityRegistry, abi: identityRegistryAbi, functionName: "ownerOf", args: [BigInt(ids[name])] }),
    ]);
    if (getAddress(owner) !== f.owner) throw new Error(`Agent #${ids[name]} is not owned by ${f.owner}.`);
    if (current !== uri) {
      steps.push({
        title: `update agent #${ids[name]}'s registration file to match ${name}'s ENS records`,
        signer: "owner",
        to: identityRegistry,
        data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentURI", args: [BigInt(ids[name]), uri] }),
      });
    }
  }
  // The buyer agent's ERC-8004 wallet is the wallet it pays from; it signs its consent (EIP-712).
  for (const name of f.agents) {
    const id = BigInt(ids[name]);
    if (!todo.includes(name)) {
      const wallet = await publicClient.readContract({ address: identityRegistry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [id] });
      if (getAddress(wallet) === f.addr[name]) continue;
    }
    const agent = agentWalletClient();
    if (agent.account.address !== f.addr[name]) throw new Error(`AGENT_PRIVATE_KEY is not ${name}'s wallet.`);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 240);
    const signature = await agent.signTypedData({
      account: agent.account,
      domain: { name: "ERC8004IdentityRegistry", version: "1", chainId: ERC8004_SEPOLIA.chainId, verifyingContract: identityRegistry },
      types: {
        AgentWalletSet: [
          { name: "agentId", type: "uint256" },
          { name: "newWallet", type: "address" },
          { name: "owner", type: "address" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "AgentWalletSet",
      message: { agentId: id, newWallet: f.addr[name], owner: f.owner, deadline },
    });
    steps.push({
      title: `set agent #${id}'s wallet to ${f.addr[name]} (signed by that wallet, valid 4 min)`,
      signer: "owner",
      to: identityRegistry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentWallet", args: [id, f.addr[name], deadline, signature] }),
    });
  }

  await run(
    f,
    {
      title: `ERC-8004 identities in ${identityRegistry}`,
      steps,
      reads: f.names.flatMap((n) => identityReads(n, ids[n])),
      allowed: () => true,
      check: (v) => {
        const problems: string[] = [];
        for (const n of f.names) {
          if (!v.get(`${n} erc8004 #${ids[n]}`)?.startsWith(`name=${n} agentId=${ids[n]} `)) problems.push(`agent #${ids[n]} does not describe ${n}`);
          if (v.get(`${n} erc8004 #${ids[n]} owner`) !== f.owner) problems.push(`agent #${ids[n]} is not owned by ${f.owner}`);
        }
        for (const n of f.agents) {
          if (v.get(`${n} erc8004 #${ids[n]} wallet`) !== f.addr[n]) problems.push(`agent #${ids[n]}'s wallet is not ${f.addr[n]}`);
        }
        return problems;
      },
    },
    {
      ...opts,
      onReceipt: (_s, receipt, d) => {
        for (const log of parseEventLogs({ abi: identityRegistryAbi, logs: receipt.logs, eventName: "Registered" })) {
          const file = decodeAgentUri(log.args.agentURI);
          if (!file) continue;
          d.erc8004 ??= { registry: identityRegistry, agents: {} };
          d.erc8004.agents[file.name] = Number(log.args.agentId);
          if (file.registrations[0]?.agentId !== Number(log.args.agentId)) {
            console.log(`  ! ${file.name} got agent #${log.args.agentId}, not #${file.registrations[0]?.agentId}: run erc8004 again to fix its file`);
          }
        }
      },
    },
  );
}

// ---------------------------------------------------------------- ENSIP-25 / ENSIP-31 / ENSIP-11

export const paymentPreference = (): Hex => interopAddress(BASE_SEPOLIA, USDC_BASE_SEPOLIA);

export async function standards(f: Fleet, opts: RunOptions): Promise<void> {
  const ids = loadDeployment(f.parent).erc8004?.agents ?? {};
  const missing = f.names.filter((n) => ids[n] === undefined);
  if (missing.length) throw new Error(`Register ${missing.join(", ")} with erc8004 first.`);
  const pref = paymentPreference();
  const reads = recordReads(f, ids);
  const before = await simulate([], signers(f), reads);
  const current = new Map(reads.map((r, i) => [`${r.name} ${readKey(r)}`, before.values[i]]));
  const has = (name: string, read: ProfileRead) => Boolean(current.get(`${name} ${readLabel(read)}`));

  const calls: Hex[] = [];
  for (const name of f.names) {
    const key = agentRegistrationKey(ids[name]);
    if (has(name, { kind: "text", key })) continue;
    calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, "1"] }));
  }
  for (const name of f.services) {
    if (!has(name, { kind: "data", key: PAYMENT_PREFERENCE_KEY })) {
      calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dnsEncode(name), PAYMENT_PREFERENCE_KEY, pref] }));
    }
    if (!has(name, { kind: "addr", coinType: BASE_COIN })) {
      calls.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [dnsEncode(name), BASE_COIN, f.addr[name]] }));
    }
  }
  const steps: Step[] = calls.length
    ? [{
        title: `resolver multicall: ${calls.length} new records (ENSIP-25 links, ENSIP-31 payment preference, Base Sepolia address)`,
        signer: "owner",
        to: f.resolver,
        data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }),
      }]
    : [];
  const newKeys = new Set([...f.names.map((n) => agentRegistrationKey(ids[n])), `data:${PAYMENT_PREFERENCE_KEY}`, `addr(${BASE_COIN})`]);
  await run(
    f,
    {
      title: `ENSIP-25 / ENSIP-31 records on ${f.resolver}`,
      steps,
      reads,
      allowed: (c) => c.before === "" && newKeys.has(c.key),
      check: (v) => {
        const problems: string[] = [];
        for (const n of f.names) {
          if (v.get(`${n} ${agentRegistrationKey(ids[n])}`) !== "1") problems.push(`${n} has no ENSIP-25 link to agent #${ids[n]}`);
        }
        for (const n of f.services) {
          const parsed = parseInteropList((v.get(`${n} data:${PAYMENT_PREFERENCE_KEY}`) || "0x") as Hex);
          if (!parsed?.some((e) => e.chainId === BigInt(BASE_SEPOLIA) && e.address === USDC_BASE_SEPOLIA)) {
            problems.push(`${n} does not prefer USDC on Base Sepolia`);
          }
          if (v.get(`${n} addr(${BASE_COIN})`) !== f.addr[n]) problems.push(`${n} has no Base Sepolia address`);
        }
        return problems;
      },
    },
    opts,
  );
}

// ---------------------------------------------------------------- Enhanced Access Control

async function setterGrant(f: Fleet, key: string) {
  const setter = encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: ["0x", key, ""] });
  const [, resource, roleBitmap] = await publicClient.readContract({
    address: f.resolver,
    abi: permissionedResolverAbi,
    functionName: "decodeSetter",
    args: [setter],
  });
  return { setter, resource, roleBitmap };
}

function roleRead(f: Fleet, key: string, resource: bigint, roleBitmap: bigint): Read {
  return {
    name: f.agent,
    label: `may set ${key}`,
    to: f.resolver,
    data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "hasRoles", args: [resource, roleBitmap, f.agent] }),
    decode: (d) => String(decodeFunctionResult({ abi: permissionedResolverAbi, functionName: "hasRoles", data: d })),
  };
}

export async function delegate(f: Fleet, opts: RunOptions): Promise<void> {
  if (!f.agents.length) throw new Error(`${f.parent} lists no agents in ${AGENTS_KEY}.`);
  const agentName = f.agents[0];
  const grant = await setterGrant(f, LAST_PURCHASE_KEY);
  const price = await setterGrant(f, PRICE_KEY);
  const description = await setterGrant(f, "description");
  const [allowed, balance] = await Promise.all([
    publicClient.readContract({ address: f.resolver, abi: permissionedResolverAbi, functionName: "hasRoles", args: [grant.resource, grant.roleBitmap, f.agent] }),
    publicClient.getBalance({ address: f.agent }),
  ]);
  const steps: Step[] = [];
  if (!allowed) {
    steps.push({
      title: `let ${f.agent} set only "${LAST_PURCHASE_KEY}" on this resolver (grantSetterRoles)`,
      signer: "owner",
      to: f.resolver,
      data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [grant.setter, f.agent] }),
    });
  }
  if (balance < AGENT_TOP_UP / 2n) {
    steps.push({ title: `send ${formatEther(AGENT_TOP_UP)} SepoliaETH to the agent for its own gas`, signer: "owner", to: f.agent, data: "0x", value: AGENT_TOP_UP });
  }
  const sample = JSON.stringify({ service: f.services[0], amount: "0.50 USDC", network: `eip155:${BASE_SEPOLIA}`, tx: `0x${"0".repeat(64)}`, at: new Date().toISOString() });
  const setText = (name: string, key: string, value: string) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] });
  steps.push(
    { title: `agent writes ${LAST_PURCHASE_KEY} on ${agentName}`, signer: "agent", to: f.resolver, data: setText(agentName, LAST_PURCHASE_KEY, sample), probe: "ok" },
    { title: `agent tries to change ${f.services[0]}'s price`, signer: "agent", to: f.resolver, data: setText(f.services[0], PRICE_KEY, "0.00"), probe: "revert" },
    { title: `agent tries to change ${agentName}'s description`, signer: "agent", to: f.resolver, data: setText(agentName, "description", "x"), probe: "revert" },
  );
  await run(
    f,
    {
      title: "Enhanced Access Control: the buyer agent edits one record itself",
      steps,
      reads: [
        ...recordReads(f),
        roleRead(f, LAST_PURCHASE_KEY, grant.resource, grant.roleBitmap),
        roleRead(f, PRICE_KEY, price.resource, price.roleBitmap),
        roleRead(f, "description", description.resource, description.roleBitmap),
      ],
      allowed: (c) => c.key === `may set ${LAST_PURCHASE_KEY}`,
      check: (v) => {
        const problems: string[] = [];
        if (v.get(`${f.agent} may set ${LAST_PURCHASE_KEY}`) !== "true") problems.push("the agent cannot set its record");
        if (v.get(`${f.agent} may set ${PRICE_KEY}`) !== "false") problems.push("the agent could change prices");
        if (v.get(`${f.agent} may set description`) !== "false") problems.push("the agent could change descriptions");
        return problems;
      },
    },
    opts,
  );
  console.log(`  agent balance: ${formatEther(balance)} SepoliaETH`);
}

// ---------------------------------------------------------------- the agent's own record

const baseClient = () =>
  createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined) });

export interface Purchase {
  service: string;
  amount: string;
  network: string;
  tx: Hex;
  at: string;
}

/** USDC base units as "1.00 USDC", like the price records. */
export function usdc(units: bigint): string {
  const [whole, frac = ""] = formatUnits(units, 6).split(".");
  return `${whole}.${frac.padEnd(2, "0")} USDC`;
}

/** Parse "1.00 USDC" or "1.00" into USDC base units. */
export function priceUnits(price: string): bigint | null {
  const m = /^\s*([0-9]+(?:\.[0-9]{1,6})?)/.exec(price);
  return m ? parseUnits(m[1], 6) : null;
}

/** Read a USDC payment on Base Sepolia and check it against the service's ENS records. */
export async function checkPurchase(f: Fleet, service: string, tx: Hex): Promise<{ purchase: Purchase; problems: string[] }> {
  const receipt = await baseClient().getTransactionReceipt({ hash: tx });
  const block = await baseClient().getBlock({ blockNumber: receipt.blockNumber });
  const transfers = parseEventLogs({ abi: erc20Abi, logs: receipt.logs, eventName: "Transfer" }).filter(
    (l) => getAddress(l.address) === USDC_BASE_SEPOLIA && getAddress(l.args.from) === f.agent,
  );
  const [priceRecord, payTo] = await Promise.all([
    readProfile(service, { kind: "text", key: PRICE_KEY }),
    readProfile(service, { kind: "addr", coinType: BASE_COIN }),
  ]);
  const payee = payTo || f.addr[service];
  const problems: string[] = [];
  if (receipt.status !== "success") problems.push("the payment transaction failed");
  if (transfers.length !== 1) problems.push(`expected one USDC transfer from ${f.agent}, found ${transfers.length}`);
  const t = transfers[0];
  if (t && getAddress(t.args.to) !== getAddress(payee)) problems.push(`paid ${t.args.to}, but ${service} is paid at ${payee}`);
  if (t && t.args.value !== priceUnits(priceRecord)) problems.push(`paid ${usdc(t.args.value)}, but ${service} costs ${priceRecord}`);
  return {
    purchase: {
      service,
      amount: usdc(t?.args.value ?? 0n),
      network: `eip155:${BASE_SEPOLIA}`,
      tx,
      at: new Date(Number(block.timestamp) * 1000).toISOString(),
    },
    problems,
  };
}

/** One of the buyer agent's real purchases (gcms-compare, 1 USDC, Base Sepolia). */
export const SAMPLE_PURCHASE: Hex = "0xe6929649383d8ec102bc196d967dd68343ae33c37adbc8b42c0cc411ef2d2e44";

export async function agentRecord(f: Fleet, opts: RunOptions & { service?: string; tx?: Hex }): Promise<void> {
  if (!f.agents.length) throw new Error(`${f.parent} lists no agents in ${AGENTS_KEY}.`);
  const agentName = f.agents[0];
  const service = opts.service ?? f.services.find((s) => s.startsWith("gcms-compare.")) ?? f.services[0];
  if (!f.services.includes(service)) throw new Error(`${service} is not one of ${f.parent}'s services.`);
  const { purchase, problems } = await checkPurchase(f, service, opts.tx ?? SAMPLE_PURCHASE);
  for (const p of problems) console.log(`  ✗ ${p}`);
  if (problems.length) throw new Error("That payment does not match the service's ENS records.");
  console.log(`  payment checked on Base Sepolia: ${purchase.amount} from ${f.agent} for ${service}`);
  const value = JSON.stringify(purchase);
  const [balance, current] = await Promise.all([
    publicClient.getBalance({ address: f.agent }),
    readProfile(agentName, { kind: "text", key: LAST_PURCHASE_KEY }),
  ]);
  await run(
    f,
    {
      title: `the buyer agent records its last purchase on ${agentName}, with its own key`,
      steps: current === value ? [] : [{
        title: `setText(${agentName}, ${LAST_PURCHASE_KEY})`,
        signer: "agent",
        to: f.resolver,
        data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(agentName), LAST_PURCHASE_KEY, value] }),
      }],
      reads: recordReads(f),
      allowed: (c) => c.name === agentName && c.key === LAST_PURCHASE_KEY,
      check: (v) => (v.get(`${agentName} ${LAST_PURCHASE_KEY}`) === value ? [] : ["the record does not hold the purchase"]),
    },
    opts,
  );
  console.log(`  agent balance: ${formatEther(balance)} SepoliaETH`);
}

// ---------------------------------------------------------------- A2A (after the deploy)

/** Files hashed into xyz.invoka.code (api/app/services.py, _CODE_FILES). */
const CODE_FILES = ["gcms.py", "comparison.py", "mona.py", "pubchem.py", "services.py", "library.py", "doseresponse.py", "txexplain.py", "spectral_library/gcms_ei_library.json"];

/** xyz.invoka.code of the analysis code in this checkout, or null outside a full checkout. */
export function localCodeHash(dir = "../api/app"): string | null {
  if (!CODE_FILES.every((file) => existsSync(`${dir}/${file}`))) return null;
  const digest = createHash("sha256");
  for (const file of CODE_FILES) {
    digest.update(file);
    digest.update(readFileSync(`${dir}/${file}`));
  }
  return digest.digest("hex");
}

/** Why the live site cannot back the A2A records yet (empty when it can). */
async function a2aLiveProblems(f: Fleet, site: string, cards: Record<string, string>, code: string): Promise<string[]> {
  const problems: string[] = [];
  const getJson = async (url: string) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const published = (await getJson(`${site}/ens/records`)) as { services?: { name: string; records: Record<string, string> }[] } | null;
  for (const name of f.services) {
    const card = await getJson(cards[name]);
    if (card?.name !== name || !Array.isArray(card.supportedInterfaces)) problems.push(`${cards[name]} does not serve ${name}'s agent card`);
    const live = published?.services?.find((s) => s.name === name)?.records;
    if (live?.[CODE_KEY] !== code) problems.push(`the live site does not run this checkout's code for ${name} (${CODE_KEY})`);
  }
  return problems;
}

/**
 * After the deploy: publish each service's agent-endpoint[a2a] (its agent card), the new
 * xyz.invoka.code, and ERC-8004 registration files that list the A2A endpoint. `--send`
 * refuses until the live site serves the cards and this checkout's code.
 */
export async function a2a(f: Fleet, opts: RunOptions): Promise<void> {
  const ids = loadDeployment(f.parent).erc8004?.agents ?? {};
  const missing = f.services.filter((n) => ids[n] === undefined);
  if (missing.length) throw new Error(`Register ${missing.join(", ")} with erc8004 first.`);
  const code = localCodeHash();
  if (!code) throw new Error("Run this from ens/ in a full checkout: the code hash comes from ../api/app.");
  const site = (await readProfile(f.parent, { kind: "text", key: "url" })).replace(/\/+$/, "");
  const cards = Object.fromEntries(
    f.services.map((n) => [n, `${site}/services/${labelOf(n)}/.well-known/agent-card.json`]),
  );
  const current = await simulate([], signers(f), f.services.flatMap((name) => [
    { name, read: { kind: "text" as const, key: "agent-endpoint[a2a]" } },
    { name, read: { kind: "text" as const, key: CODE_KEY } },
  ]));

  const calls: Hex[] = [];
  const setText = (name: string, key: string, value: string) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] });
  f.services.forEach((name, i) => {
    if (current.values[2 * i] !== cards[name]) calls.push(setText(name, "agent-endpoint[a2a]", cards[name]));
    if (current.values[2 * i + 1] !== code) calls.push(setText(name, CODE_KEY, code));
  });
  const steps: Step[] = calls.length
    ? [{
        title: `resolver multicall: ${calls.length} records (agent-endpoint[a2a] and ${CODE_KEY} on the services)`,
        signer: "owner",
        to: f.resolver,
        data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "multicall", args: [calls] }),
      }]
    : [];
  for (const name of f.services) {
    const uri = toDataUri(await registrationFile(f, name, ids[name], { "agent-endpoint[a2a]": cards[name] }));
    const onChain = await publicClient.readContract({ address: identityRegistry, abi: identityRegistryAbi, functionName: "tokenURI", args: [BigInt(ids[name])] });
    if (onChain === uri) continue;
    steps.push({
      title: `agent #${ids[name]}: registration file lists ${name}'s A2A agent card`,
      signer: "owner",
      to: identityRegistry,
      data: encodeFunctionData({ abi: identityRegistryAbi, functionName: "setAgentURI", args: [BigInt(ids[name]), uri] }),
    });
  }

  const problems = steps.length ? await a2aLiveProblems(f, site, cards, code) : [];
  if (problems.length) {
    console.log("\nNot ready to send: deploy first.");
    for (const p of problems) console.log(`  - ${p}`);
    if (opts.send) throw new Error("The live site does not serve the A2A cards and this code yet, so nothing was sent.");
  }
  await run(
    f,
    {
      title: "A2A: agent cards on ENS and in ERC-8004",
      steps,
      reads: [...recordReads(f, ids), ...f.services.flatMap((n) => identityReads(n, ids[n]))],
      allowed: (c) =>
        (f.services.includes(c.name) && (c.key === "agent-endpoint[a2a]" || c.key === CODE_KEY)) || c.key.startsWith("erc8004 #"),
      check: (v) => {
        const out: string[] = [];
        for (const n of f.services) {
          if (v.get(`${n} agent-endpoint[a2a]`) !== cards[n]) out.push(`${n} does not point to its agent card`);
          if (v.get(`${n} ${CODE_KEY}`) !== code) out.push(`${n} does not publish this checkout's code hash`);
          if (!v.get(`${n} erc8004 #${ids[n]}`)?.includes("A2A")) out.push(`agent #${ids[n]}'s file does not list A2A`);
        }
        return out;
      },
    },
    opts,
  );
}

