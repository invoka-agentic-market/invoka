/**
 * Per-user buyer agents: <label>.agents.<parent> (Sepolia, ENSv2).
 *
 *   user-agents [--send]                         owner: create the namespace agents.<parent> with its own
 *                                                subname registry, and give the server's registrar wallet
 *                                                only the right to register new names in it
 *   user-agent <label> --owner 0x… --agent 0x… [--send]
 *                                                registrar: register one agent name for a user, exactly
 *                                                like the web app does (POST /api/agents)
 *
 * Each agent name gets its OWN Permissioned Resolver. The deployed resolver scopes a setter grant to a
 * record key, not to a name, so a shared resolver would let one user's agent write another's
 * xyz.invoka.last-purchase. With one resolver per name, the agent's grant only reaches its own name.
 * The resolver is set up in one transaction (VerifiableFactory.deployProxy + initialize):
 *   - the user's wallet gets every role (it owns its records),
 *   - the records are written during initialize (no role needed then),
 *   - the agent gets ROLE_SET_TEXT for xyz.invoka.last-purchase only,
 *   - nobody else keeps a role (the factory gets the text admin role for the grant and gives it back).
 * The registrar keeps no role on the resolver, so after creation it cannot change the user's records.
 */
import {
  encodeAbiParameters,
  encodeFunctionData,
  decodeFunctionResult,
  formatEther,
  getAddress,
  keccak256,
  namehash,
  parseEther,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  ALL_ROLES,
  ROLE_REGISTRAR,
  ROLE_SET_RESOLVER,
  ROLE_SET_RESOLVER_ADMIN,
  ROLE_SET_TEXT,
  ROLE_SET_TEXT_ADMIN,
  ethRegistryAbi,
  permissionedResolverAbi,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "./abis.js";
import { PRICE_KEY, RECORD_PREFIX, SEPOLIA_V2, publicClient, registrarWalletClient, walletClient } from "./config.js";
import { BASE_SEPOLIA, recordReads, paymentPreference, type Fleet } from "./agents.js";
import { dryRun, loadDeployment, saveDeployment, send, type Plan, type Read, type Signers, type Step } from "./plan.js";
import {
  LAST_PURCHASE_KEY,
  PAYMENT_PREFERENCE_KEY,
  dnsEncode,
  evmCoinType,
  predictProxyAddress,
  readProfile,
  userRegistrySalt,
} from "./v2.js";

export const NAMESPACE_LABEL = "agents";
export const MAX_PER_RUN_KEY = `${RECORD_PREFIX}.max-per-run`;
export const NAMESPACE_DESCRIPTION =
  "Buyer agents of Invoka users. Each name belongs to its user's wallet; its agent pays for lab analyses with x402.";
const ROLE_KEY = `${RECORD_PREFIX}.role`;
/** The token roles a user gets on their agent name: they may point it at another resolver. */
export const USER_NAME_ROLES = ROLE_SET_RESOLVER | ROLE_SET_RESOLVER_ADMIN;
/** Sepolia ETH the registrar gives a new agent, for its own last-purchase writes. */
export const AGENT_GAS = parseEther("0.00005");
/** What the owner sends the registrar hot wallet (it pays for every new agent). */
const REGISTRAR_FUNDING = parseEther("0.003");

const factory = getAddress(SEPOLIA_V2.verifiableFactory);
const BASE_COIN = evmCoinType(BASE_SEPOLIA);

/**
 * Salt of an agent's own resolver: keccak256("InvokaAgentResolver", namehash, owner, agent), as in
 * web/src/lib/user-agents/ens.ts. The owner and agent are part of it, so a resolver set up for one
 * wallet is never reused for another wallet's registration of the same label. (spike-test, the
 * first agent, used an earlier salt; once a name is registered its resolver is read from the
 * registry instead.)
 */
export function agentResolverSalt(name: string, owner: Address, agent: Address): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "address" }],
        [keccak256(stringToHex("InvokaAgentResolver")), namehash(name), owner, agent],
      ),
    ),
  );
}

export interface AgentRecords {
  description: string;
  url?: string;
  maxPerRun: string;
}

/** initialize(grants, calls) of an agent's own resolver. */
export function agentResolverInit(name: string, user: Address, agent: Address, r: AgentRecords): Hex {
  const n = dnsEncode(name);
  const text = (key: string, value: string) =>
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [n, key, value] });
  const calls: Hex[] = [
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [n, 60n, agent] }),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [n, BASE_COIN, agent] }),
    text("description", r.description),
    ...(r.url ? [text("url", r.url)] : []),
    text(ROLE_KEY, "buyer"),
    text(MAX_PER_RUN_KEY, r.maxPerRun),
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [n, PAYMENT_PREFERENCE_KEY, paymentPreference()] }),
    // The agent may set this one key, on this resolver only (it serves only this name).
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "grantSetterRoles",
      args: [encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: ["0x", LAST_PURCHASE_KEY, ""] }), agent],
    }),
    // initialize runs as the factory: it held the text admin role only for the grant above.
    encodeFunctionData({ abi: permissionedResolverAbi, functionName: "revokeRootRoles", args: [ROLE_SET_TEXT_ADMIN, factory] }),
  ];
  return encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "initialize",
    args: [[{ account: user, roleBitmap: ALL_ROLES }, { account: factory, roleBitmap: ROLE_SET_TEXT_ADMIN }], calls],
  });
}

// ---------------------------------------------------------------- shared state

interface Namespace {
  parent: string;
  name: string;
  /** labagents.eth's own subname registry, where "agents" is registered. */
  parentRegistry: Address;
  /** agents.labagents.eth's subname registry. */
  registry: Address;
  salt: bigint;
  /** The parent's resolver, which serves agents.labagents.eth itself (owner-only). */
  houseResolver: Address;
  expiry: bigint;
}

async function namespace(f: Fleet): Promise<Namespace> {
  const d = loadDeployment(f.parent);
  if (!d.subregistry) throw new Error(`${f.parent} has no subname registry yet: run subnames first.`);
  const name = `${NAMESPACE_LABEL}.${f.parent}`;
  const salt = userRegistrySalt(name);
  return {
    parent: f.parent,
    name,
    parentRegistry: getAddress(d.subregistry),
    registry: await predictProxyAddress(f.owner, salt),
    salt,
    houseResolver: f.resolver,
    expiry: f.expiry,
  };
}

const isDeployed = async (a: Address) => ((await publicClient.getCode({ address: a })) ?? "0x").length > 2;

function view(name: string, label: string, to: Address, data: Hex, decode: (d: Hex) => string): Read {
  return { name, label, to, data, decode };
}

const addrOrEmpty = (a: string) => (a === zeroAddress ? "" : getAddress(a));

function registryOwnerRead(ns: string, registry: Address, label: string, name: string): Read {
  return view(name, "owner", registry, encodeFunctionData({ abi: userRegistryAbi, functionName: "findOwner", args: [label] }), (d) =>
    addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "findOwner", data: d })),
  );
}

function rootRolesRead(name: string, contract: Address, abi: "registry" | "resolver", who: string, account: Address): Read {
  const a = abi === "registry" ? userRegistryAbi : permissionedResolverAbi;
  return view(name, `root roles of ${who}`, contract, encodeFunctionData({ abi: a, functionName: "roles", args: [0n, account] }), (d) =>
    `0x${(decodeFunctionResult({ abi: a, functionName: "roles", data: d }) as bigint).toString(16)}`,
  );
}

function namespaceReads(ns: Namespace, owner: Address, registrar: Address): Read[] {
  return [
    registryOwnerRead(ns.parent, ns.parentRegistry, NAMESPACE_LABEL, ns.name),
    view(ns.name, "subregistry", ns.parentRegistry, encodeFunctionData({ abi: userRegistryAbi, functionName: "getSubregistry", args: [NAMESPACE_LABEL] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "getSubregistry", data: d })),
    ),
    view(ns.name, "registry parent", ns.registry, encodeFunctionData({ abi: userRegistryAbi, functionName: "getParent" }), (d) => {
      const [p, l] = decodeFunctionResult({ abi: userRegistryAbi, functionName: "getParent", data: d });
      return p === zeroAddress ? "" : `${getAddress(p)} "${l}"`;
    }),
    rootRolesRead(ns.name, ns.registry, "registry", "owner", owner),
    rootRolesRead(ns.name, ns.registry, "registry", "registrar", registrar),
    rootRolesRead(ns.parent, ns.parentRegistry, "registry", "registrar", registrar),
    rootRolesRead(ns.parent, ns.houseResolver, "resolver", "registrar", registrar),
    { name: ns.name, read: { kind: "text", key: "description" } },
  ];
}

function setText(name: string, key: string, value: string): Hex {
  return encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] });
}

/** Writes the registrar must never be able to make (simulated; each must revert). */
async function registrarProbes(f: Fleet, ns: Namespace): Promise<Step[]> {
  const service = f.services[0];
  const serviceLabel = service.split(".")[0];
  const tokenId = await publicClient.readContract({ address: ns.parentRegistry, abi: userRegistryAbi, functionName: "findTokenId", args: [serviceLabel] });
  return [
    { title: `registrar changes ${service}'s price`, signer: "registrar", to: ns.houseResolver, data: setText(service, PRICE_KEY, "0.00"), probe: "revert" },
    { title: `registrar changes ${f.agents[0] ?? f.parent}'s description`, signer: "registrar", to: ns.houseResolver, data: setText(f.agents[0] ?? f.parent, "description", "x"), probe: "revert" },
    {
      title: `registrar points ${service} at another resolver`,
      signer: "registrar",
      to: ns.parentRegistry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "setResolver", args: [tokenId, factory] }),
      probe: "revert",
    },
    {
      title: `registrar registers a new name under ${f.parent}`,
      signer: "registrar",
      to: ns.parentRegistry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: ["registrar-probe", f.owner, zeroAddress, ns.houseResolver, 0n, ns.expiry] }),
      probe: "revert",
    },
  ];
}

// ---------------------------------------------------------------- the namespace (owner)

export async function userAgentsNamespace(f: Fleet, opts: { send: boolean }): Promise<void> {
  const ns = await namespace(f);
  const registrar = registrarWalletClient().account.address;
  const deployed = await isDeployed(ns.registry);
  const steps: Step[] = [];
  if (!deployed) {
    steps.push({
      title: `deploy ${ns.name}'s subname registry ${ns.registry} (UserRegistry proxy: ${f.owner} gets all roles, the registrar ${registrar} only ROLE_REGISTRAR)`,
      signer: "owner",
      to: factory,
      data: encodeFunctionData({
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [
          getAddress(SEPOLIA_V2.userRegistryImpl),
          ns.salt,
          encodeFunctionData({
            abi: userRegistryAbi,
            functionName: "initialize",
            args: [[{ account: f.owner, roleBitmap: ALL_ROLES }, { account: registrar, roleBitmap: ROLE_REGISTRAR }]],
          }),
        ],
      }),
    });
  } else {
    const has = await publicClient.readContract({ address: ns.registry, abi: userRegistryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, registrar] });
    if (!has) {
      steps.push({
        title: `let the registrar ${registrar} register names in ${ns.name} (ROLE_REGISTRAR only)`,
        signer: "owner",
        to: ns.registry,
        data: encodeFunctionData({ abi: userRegistryAbi, functionName: "grantRootRoles", args: [ROLE_REGISTRAR, registrar] }),
      });
    }
  }
  const owner = await publicClient.readContract({ address: ns.parentRegistry, abi: userRegistryAbi, functionName: "findOwner", args: [NAMESPACE_LABEL] });
  if (owner === zeroAddress) {
    steps.push({
      title: `register ${ns.name}: owner ${f.owner}, subregistry ${ns.registry}, resolver ${ns.houseResolver}, expires with ${f.parent}`,
      signer: "owner",
      to: ns.parentRegistry,
      data: encodeFunctionData({
        abi: userRegistryAbi,
        functionName: "register",
        args: [NAMESPACE_LABEL, f.owner, ns.registry, ns.houseResolver, 0n, ns.expiry],
      }),
    });
  }
  const parentSet =
    deployed && (await publicClient.readContract({ address: ns.registry, abi: userRegistryAbi, functionName: "getParent" }))[1] === NAMESPACE_LABEL;
  if (!parentSet) {
    steps.push({
      title: `set ${ns.registry}'s parent to ${ns.name}`,
      signer: "owner",
      to: ns.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "setParent", args: [ns.parentRegistry, NAMESPACE_LABEL] }),
    });
  }
  if (!(await readProfile(ns.name, { kind: "text", key: "description" }))) {
    steps.push({
      title: `describe ${ns.name} (one new text record on the parent's resolver)`,
      signer: "owner",
      to: ns.houseResolver,
      data: setText(ns.name, "description", NAMESPACE_DESCRIPTION),
    });
  }
  const balance = await publicClient.getBalance({ address: registrar });
  if (balance < REGISTRAR_FUNDING / 3n) {
    steps.push({ title: `send ${formatEther(REGISTRAR_FUNDING)} SepoliaETH to the registrar for gas`, signer: "owner", to: registrar, data: "0x", value: REGISTRAR_FUNDING });
  }
  // A name the registrar may register once the namespace exists (simulated after the steps).
  steps.push({
    title: `registrar registers a probe name in ${ns.name}`,
    signer: "registrar",
    to: ns.registry,
    data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: ["registrar-probe", registrar, zeroAddress, zeroAddress, 0n, ns.expiry] }),
    probe: "ok",
  });
  steps.push(...(await registrarProbes(f, ns)));

  const reads = [...recordReads(f), ...namespaceReads(ns, f.owner, registrar)];
  const plan: Plan = {
    title: `per-user agents under ${ns.name}`,
    steps,
    reads,
    allowed: (c) => c.name === ns.name,
    check: (v) => {
      const p: string[] = [];
      if (v.get(`${ns.name} owner`) !== f.owner) p.push(`${ns.name} is not owned by ${f.owner}`);
      if (v.get(`${ns.name} subregistry`) !== ns.registry) p.push(`${ns.name} does not use ${ns.registry}`);
      if (v.get(`${ns.name} registry parent`) !== `${ns.parentRegistry} "${NAMESPACE_LABEL}"`) p.push("the registry's parent is not set");
      if (v.get(`${ns.name} root roles of registrar`) !== `0x${ROLE_REGISTRAR.toString(16)}`) p.push("the registrar must hold exactly ROLE_REGISTRAR on the namespace registry");
      if (v.get(`${f.parent} root roles of registrar`) !== "0x0") p.push(`the registrar holds roles on ${f.parent}'s registry or resolver`);
      return p;
    },
  };
  await runPlan(f.parent, plan, { owner: f.owner, agent: f.agent, registrar }, opts, (d) => {
    d.userAgents ??= { namespace: ns.name, registry: ns.registry, registrar, agents: {} };
    d.userAgents.registry = ns.registry;
    d.userAgents.registrar = registrar;
  });
}

// ---------------------------------------------------------------- one agent (registrar)

export async function userAgent(
  f: Fleet,
  label: string,
  opts: { send: boolean; owner: Address; agent: Address; maxPerRun: string },
): Promise<void> {
  if (!/^[a-z0-9-]{3,20}$/.test(label) || label.startsWith("-") || label.endsWith("-")) throw new Error("Label: 3 to 20 of a-z, 0-9 and -.");
  const ns = await namespace(f);
  if (!(await isDeployed(ns.registry))) throw new Error(`Run user-agents --send first: ${ns.name} has no registry yet.`);
  const registrar = registrarWalletClient().account.address;
  const user = getAddress(opts.owner);
  const agent = getAddress(opts.agent);
  const name = `${label}.${ns.name}`;
  const salt = agentResolverSalt(name, user, agent);
  const owner = await publicClient.readContract({ address: ns.registry, abi: userRegistryAbi, functionName: "findOwner", args: [label] });
  // Once registered, the name's resolver is the one in the registry.
  const resolver =
    owner === zeroAddress
      ? await predictProxyAddress(registrar, salt)
      : getAddress(await publicClient.readContract({ address: ns.registry, abi: userRegistryAbi, functionName: "getResolver", args: [label] }));
  const stranger = getAddress(`0x${keccak256(stringToHex("another user's agent")).slice(26)}`);
  const records: AgentRecords = {
    description: `Buyer agent owned by ${user}. It pays for Invoka lab analyses with x402 (USDC on Base Sepolia).`,
    url: (await readProfile(f.parent, { kind: "text", key: "url" })) || undefined,
    maxPerRun: opts.maxPerRun,
  };
  const steps: Step[] = [];
  if (!(await isDeployed(resolver))) {
    steps.push({
      title: `deploy ${name}'s own resolver ${resolver} (owner ${user}; records set; the agent may set only ${LAST_PURCHASE_KEY})`,
      signer: "registrar",
      to: factory,
      data: encodeFunctionData({
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [getAddress(SEPOLIA_V2.permissionedResolverImpl), salt, agentResolverInit(name, user, agent, records)],
      }),
    });
  }
  if (owner === zeroAddress) {
    steps.push({
      title: `register ${name}: owner ${user} (may change its resolver), resolver ${resolver}`,
      signer: "registrar",
      to: ns.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [label, user, zeroAddress, resolver, USER_NAME_ROLES, ns.expiry] }),
    });
  } else if (getAddress(owner) !== user) {
    throw new Error(`${name} is taken by ${owner}.`);
  }
  if ((await publicClient.getBalance({ address: agent })) < AGENT_GAS / 2n) {
    steps.push({ title: `send ${formatEther(AGENT_GAS)} SepoliaETH to the agent for its own record writes`, signer: "registrar", to: agent, data: "0x", value: AGENT_GAS });
  }
  const purchase = JSON.stringify({ service: f.services[0], amount: "0.50 USDC", network: `eip155:${BASE_SEPOLIA}`, tx: `0x${"0".repeat(64)}`, at: new Date().toISOString() });
  const tokenId = await publicClient.readContract({ address: ns.registry, abi: userRegistryAbi, functionName: "findTokenId", args: [label] });
  steps.push(
    { title: `agent writes ${LAST_PURCHASE_KEY} on ${name}`, signer: "agent", to: resolver, data: setText(name, LAST_PURCHASE_KEY, purchase), probe: "ok" },
    { title: `agent changes its own ${MAX_PER_RUN_KEY}`, signer: "agent", to: resolver, data: setText(name, MAX_PER_RUN_KEY, "1000"), probe: "revert" },
    { title: `agent changes its own description`, signer: "agent", to: resolver, data: setText(name, "description", "x"), probe: "revert" },
    { title: `agent writes ${LAST_PURCHASE_KEY} on ${f.agents[0]}`, signer: "agent", to: f.resolver, data: setText(f.agents[0], LAST_PURCHASE_KEY, purchase), probe: "revert" },
    { title: `another user's agent writes ${LAST_PURCHASE_KEY} on ${name}`, signer: "stranger", to: resolver, data: setText(name, LAST_PURCHASE_KEY, purchase), probe: "revert" },
    { title: `registrar changes ${name}'s ${MAX_PER_RUN_KEY}`, signer: "registrar", to: resolver, data: setText(name, MAX_PER_RUN_KEY, "1000"), probe: "revert" },
    {
      title: `registrar points ${name} at another resolver`,
      signer: "registrar",
      to: ns.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "setResolver", args: [tokenId, factory] }),
      probe: "revert",
    },
    {
      title: `registrar registers ${name} again`,
      signer: "registrar",
      to: ns.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [label, registrar, zeroAddress, resolver, 0n, ns.expiry] }),
      probe: "revert",
    },
    { title: `user changes its agent's ${MAX_PER_RUN_KEY}`, signer: "user", to: resolver, data: setText(name, MAX_PER_RUN_KEY, "0.50"), probe: "ok" },
    ...(await registrarProbes(f, ns)),
  );
  const agentRead = (key: string): Read => ({ name, read: { kind: "text", key } });
  const lastPurchaseResource = BigInt(keccak256(stringToHex(LAST_PURCHASE_KEY)));
  const reads: Read[] = [
    ...recordReads(f),
    registryOwnerRead(ns.name, ns.registry, label, name),
    view(name, "resolver", ns.registry, encodeFunctionData({ abi: userRegistryAbi, functionName: "getResolver", args: [label] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "getResolver", data: d })),
    ),
    agentRead("description"),
    agentRead("url"),
    agentRead(ROLE_KEY),
    agentRead(MAX_PER_RUN_KEY),
    agentRead(LAST_PURCHASE_KEY),
    { name, read: { kind: "addr", coinType: 60n } },
    { name, read: { kind: "addr", coinType: BASE_COIN } },
    { name, read: { kind: "data", key: PAYMENT_PREFERENCE_KEY } },
    rootRolesRead(name, resolver, "resolver", "user", user),
    rootRolesRead(name, resolver, "resolver", "registrar", registrar),
    rootRolesRead(name, resolver, "resolver", "factory", factory),
    rootRolesRead(name, resolver, "resolver", "agent", agent),
    view(name, `agent's ${LAST_PURCHASE_KEY} roles`, resolver, encodeFunctionData({ abi: permissionedResolverAbi, functionName: "roles", args: [lastPurchaseResource, agent] }), (d) =>
      `0x${decodeFunctionResult({ abi: permissionedResolverAbi, functionName: "roles", data: d }).toString(16)}`,
    ),
  ];
  const plan: Plan = {
    title: `register ${name} for ${user}`,
    steps,
    reads,
    allowed: (c) => c.name === name,
    check: (v) => {
      const p: string[] = [];
      if (v.get(`${name} owner`) !== user) p.push(`${name} is not owned by ${user}`);
      if (v.get(`${name} resolver`) !== resolver) p.push(`${name} does not use its own resolver`);
      if (v.get(`${name} addr`) !== agent) p.push(`${name} does not resolve to the agent`);
      if (v.get(`${name} ${MAX_PER_RUN_KEY}`) !== opts.maxPerRun) p.push("max-per-run is not set");
      if (v.get(`${name} root roles of user`) !== `0x${ALL_ROLES.toString(16)}`) p.push("the user does not hold every role on its resolver");
      for (const who of ["registrar", "factory", "agent"]) {
        if (v.get(`${name} root roles of ${who}`) !== "0x0") p.push(`the ${who} holds a root role on ${name}'s resolver`);
      }
      if (v.get(`${name} agent's ${LAST_PURCHASE_KEY} roles`) !== `0x${ROLE_SET_TEXT.toString(16)}`) p.push("the agent cannot set its last purchase");
      return p;
    },
  };
  await runPlan(f.parent, plan, { owner: f.owner, agent, registrar, user, stranger }, opts, (d) => {
    d.userAgents ??= { namespace: ns.name, registry: ns.registry, registrar, agents: {} };
    d.userAgents.agents[name] = { owner: user, agent, resolver };
  });
}

// ---------------------------------------------------------------- running a plan

async function runPlan(parent: string, plan: Plan, from: Signers, opts: { send: boolean }, onSent: (d: ReturnType<typeof loadDeployment>) => void) {
  const ok = await dryRun(plan, from);
  const txs = plan.steps.filter((s) => !s.probe);
  if (!opts.send || txs.length === 0) {
    console.log(!ok ? "  ✗ the dry run failed: fix this before sending" : txs.length ? "  dry run only: add --send to broadcast" : "  nothing to send: already done");
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!ok) throw new Error("The dry run failed, so nothing was sent.");
  const wallets = {
    owner: txs.some((s) => s.signer === "owner") ? walletClient() : undefined,
    registrar: txs.some((s) => s.signer === "registrar") ? registrarWalletClient() : undefined,
  };
  if (wallets.owner && wallets.owner.account.address !== from.owner) throw new Error(`PRIVATE_KEY is not the owner (${from.owner}).`);
  const deployment = loadDeployment(parent);
  const good = await send(plan, from, wallets, deployment, () => onSent(deployment));
  saveDeployment(deployment);
  if (!good) throw new Error("Stopped: the chain does not match the plan (see above).");
}
