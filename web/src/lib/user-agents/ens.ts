/**
 * ENS side of per-user agents (Sepolia, ENSv2). Server-only.
 *
 * Names are <label>.agents.<parent>. agents.<parent> has its own subname registry, in which the
 * server's registrar wallet (ENS_REGISTRAR_KEY) holds only ROLE_REGISTRAR: it can register new
 * names there and nothing else, and it holds no role on <parent>'s own registry or resolver.
 *
 * Each agent name gets its own Permissioned Resolver, set up in one transaction
 * (VerifiableFactory.deployProxy + initialize): the user's wallet holds every role, the records are
 * written during initialize, and the agent's key may set only xyz.invoka.last-purchase. The
 * deployed resolver scopes such a grant to a key, not to a name, so one resolver per name is what
 * keeps one user's agent off another user's records. The registrar keeps no role on it.
 *
 * Same steps as `pnpm user-agent` in ens/src/user-agents.ts.
 */
import {
  concat,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getCreate2Address,
  http,
  keccak256,
  namehash,
  parseAbi,
  parseEther,
  stringToHex,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { ensClient, LAST_PURCHASE_KEY, parentName, RECORD_PREFIX } from "@/lib/ens";

export const NAMESPACE = `agents.${parentName}`;
export const MAX_PER_RUN_KEY = `${RECORD_PREFIX}.max-per-run`;
/** Spending limits a user can pick, in USDC. */
export const MAX_PER_RUN_CHOICES = ["0.50", "1.00", "2.00"] as const;
/** Sepolia ETH the registrar gives a new agent for its own last-purchase writes. */
const AGENT_GAS = parseEther("0.00005");

/** ENSv2 on Sepolia (the deployment the ENS docs pin, as in ens/src/config.ts). */
const V2 = {
  ethRegistry: getAddress("0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4"),
  verifiableFactory: getAddress("0xda70306c98e97ece36f997a21368e53298572991"),
  permissionedResolverImpl: getAddress("0x115eb53f0c60696633855f90b138178fb40b2b2c"),
};
const USDC_BASE_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const BASE_SEPOLIA = 84532;
const BASE_COIN = BigInt(0x80000000) | BigInt(BASE_SEPOLIA);
/** Every role plus its admin role. */
const ALL_ROLES = BigInt("0x" + "1".repeat(64));
const ROLE_SET_TEXT_ADMIN = BigInt(1 << 4) << BigInt(128);
/** Token roles the user gets on their name: they may point it at another resolver. */
const USER_NAME_ROLES = (BigInt(1) << BigInt(24)) | (BigInt(1) << BigInt(152));

const registryAbi = parseAbi([
  "function getSubregistry(string label) view returns (address)",
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function getResolver(string label) view returns (address)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
]);
const resolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setData(bytes name, string key, bytes value)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
]);
const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function proxyLogic() view returns (address)",
]);

const rpc = () => http(process.env.RPC_URL || undefined, { timeout: 20_000, retryCount: 1 });
const sepoliaClient = createPublicClient({ chain: sepolia, transport: rpc() });

export const dnsEncode = (name: string): Hex => toHex(packetToBytes(normalize(name)));

// ---------------------------------------------------------------- labels

const RESERVED = new Set([
  "admin", "agent", "agents", "api", "app", "concierge", "ens", "help", "house", "invoka", "labagents",
  "mcp", "official", "owner", "registrar", "root", "security", "service", "services", "support", "system", "www",
]);

/** Why a label cannot be used (null when it is well formed). */
export function labelProblem(label: unknown): string | null {
  if (typeof label !== "string") return "Pick a name.";
  if (label.length < 3 || label.length > 20) return "Use 3 to 20 characters.";
  if (!/^[a-z0-9-]+$/.test(label)) return "Use only lowercase letters, digits and hyphens.";
  if (label.startsWith("-") || label.endsWith("-") || label.includes("--")) return "Hyphens cannot start, end or repeat.";
  if (RESERVED.has(label) || label.startsWith("gcms")) return "That name is reserved.";
  return null;
}

// ---------------------------------------------------------------- the namespace

interface Namespace {
  registry: Address;
  expiry: bigint;
}

let namespaceCache: Namespace | null = null;
/** agents.<parent>'s subname registry, found on chain: ETHRegistry → <parent>'s registry → agents. */
export async function namespace(): Promise<Namespace | null> {
  if (namespaceCache) return namespaceCache;
  const [parentLabel, tld] = parentName.split(".");
  if (tld !== "eth") return null;
  const parentRegistry = await ensClient.readContract({ address: V2.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [parentLabel] });
  if (parentRegistry === zeroAddress) return null;
  const [registry, expiry] = await Promise.all([
    ensClient.readContract({ address: parentRegistry, abi: registryAbi, functionName: "getSubregistry", args: ["agents"] }),
    ensClient.readContract({ address: parentRegistry, abi: registryAbi, functionName: "findExpiry", args: ["agents"] }),
  ]);
  if (registry === zeroAddress) return null;
  namespaceCache = { registry: getAddress(registry), expiry: BigInt(expiry) };
  return namespaceCache;
}

/** Owner of <label>.agents.<parent> in the registry, or null when it is free. */
export async function nameOwner(label: string): Promise<Address | null> {
  const ns = await namespace();
  if (!ns) throw new Error(`${NAMESPACE} is not set up on ENS.`);
  const owner = await ensClient.readContract({ address: ns.registry, abi: registryAbi, functionName: "findOwner", args: [label] });
  return owner === zeroAddress ? null : getAddress(owner);
}

export async function checkLabel(label: unknown): Promise<{ available: boolean; reason?: string }> {
  const problem = labelProblem(label);
  if (problem) return { available: false, reason: problem };
  const owner = await nameOwner(label as string);
  return owner ? { available: false, reason: "That name is taken." } : { available: true };
}

// ---------------------------------------------------------------- reads

export interface AgentEns {
  owner: Address | null;
  address: Address | null;
  maxPerRun: string | null;
  lastPurchase: string | null;
}

async function text(name: string, key: string): Promise<string | null> {
  try {
    return (await ensClient.getEnsText({ name: normalize(name), key })) || null;
  } catch {
    return null;
  }
}

export async function readAgentEns(label: string): Promise<AgentEns> {
  const name = `${label}.${NAMESPACE}`;
  const [owner, address, maxPerRun, lastPurchase] = await Promise.all([
    nameOwner(label), // throws when ENS cannot be read: never mistake that for "no agent"
    ensClient.getEnsAddress({ name: normalize(name) }).catch(() => null),
    text(name, MAX_PER_RUN_KEY),
    text(name, LAST_PURCHASE_KEY),
  ]);
  return { owner, address: address ? getAddress(address) : null, maxPerRun, lastPurchase };
}

// ---------------------------------------------------------------- the registrar

let registrar: PrivateKeyAccount | null | undefined;
function registrarAccount(): PrivateKeyAccount | null {
  if (registrar === undefined) {
    const raw = (process.env.ENS_REGISTRAR_KEY || "").trim().replace(/^["']|["']$/g, "");
    try {
      registrar = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
    } catch {
      registrar = null;
    }
  }
  return registrar;
}

export const registrarConfigured = () => registrarAccount() !== null;
export const registrarAddress = () => registrarAccount()?.address ?? null;

/** Below this the registrar stops creating agents (each costs well under 0.0001 ETH plus AGENT_GAS). */
const REGISTRAR_MIN = parseEther("0.0003");
export async function registrarHasGas(): Promise<boolean> {
  const address = registrarAddress();
  if (!address) return false;
  return (await sepoliaClient.getBalance({ address })) >= REGISTRAR_MIN;
}

/**
 * Salt of an agent's own resolver: keccak256("InvokaAgentResolver", namehash, owner, agent). The
 * owner and agent are part of it, so a resolver set up for one wallet can never be reused for
 * another wallet's registration of the same label.
 */
export function resolverSalt(name: string, owner: Address, agent: Address): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "address" }],
        [keccak256(stringToHex("InvokaAgentResolver")), namehash(normalize(name)), owner, agent],
      ),
    ),
  );
}

/** Address a VerifiableFactory proxy will get (docs.ens.domains/ensv2/verifiable-factory). */
async function predictProxy(deployer: Address, salt: bigint): Promise<Address> {
  const proxyLogic = await sepoliaClient.readContract({ address: V2.verifiableFactory, abi: factoryAbi, functionName: "proxyLogic" });
  const outerSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [deployer, salt]));
  const initCode = concat(["0x3d604d80600a3d3981f3363d3d373d3d3d363d73", proxyLogic, "0x5af43d82803e903d91602b57fd5bf3", outerSalt]);
  return getCreate2Address({ from: V2.verifiableFactory, salt: outerSalt, bytecodeHash: keccak256(initCode) });
}

/** ERC-7930 address of USDC on Base Sepolia (ENSIP-31 payment preference). */
const paymentPreference = (): Hex => `0x0001000003014a34${"14"}${USDC_BASE_SEPOLIA.slice(2)}`;

function resolverInit(name: string, owner: Address, agent: Address, maxPerRun: string, url: string | null): Hex {
  const n = dnsEncode(name);
  const setText = (key: string, value: string) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [n, key, value] });
  const calls: Hex[] = [
    encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [n, BigInt(60), agent] }),
    encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [n, BASE_COIN, agent] }),
    setText("description", `Buyer agent owned by ${getAddress(owner)}. It pays for Invoka lab analyses with x402 (USDC on Base Sepolia).`),
    ...(url ? [setText("url", url)] : []),
    setText(`${RECORD_PREFIX}.role`, "buyer"),
    setText(MAX_PER_RUN_KEY, maxPerRun),
    encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [n, "payment-preference", paymentPreference()] }),
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "grantSetterRoles",
      args: [encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x", LAST_PURCHASE_KEY, ""] }), agent],
    }),
    // initialize runs as the factory: it holds the text admin role only for the grant above.
    encodeFunctionData({ abi: resolverAbi, functionName: "revokeRootRoles", args: [ROLE_SET_TEXT_ADMIN, V2.verifiableFactory] }),
  ];
  return encodeFunctionData({
    abi: resolverAbi,
    functionName: "initialize",
    args: [[{ account: owner, roleBitmap: ALL_ROLES }, { account: V2.verifiableFactory, roleBitmap: ROLE_SET_TEXT_ADMIN }], calls],
  });
}

// One registrar transaction at a time per server instance (one nonce).
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

const isNonceError = (err: unknown) => /nonce/i.test(err instanceof Error ? err.message : String(err));

export interface CreationTx {
  step: string;
  hash: Hex;
  link: string;
}

/**
 * Register <label>.agents.<parent> for `owner`, resolving to `agent`. Each step is skipped when it
 * is already done (so a failed creation can be resumed), simulated, sent and confirmed in order.
 */
export function registerAgentName(input: { label: string; owner: Address; agent: Address; maxPerRun: string }): Promise<CreationTx[]> {
  return oneAtATime(async () => {
    const account = registrarAccount();
    if (!account) throw new Error("ENS_REGISTRAR_KEY is not set.");
    const ns = await namespace();
    if (!ns) throw new Error(`${NAMESPACE} is not set up on ENS.`);
    const name = `${input.label}.${NAMESPACE}`;
    const wallet = createWalletClient({ account, chain: sepolia, transport: rpc() });
    const txs: CreationTx[] = [];
    const sendStep = async (step: string, to: Address, data: Hex, value = BigInt(0)) => {
      await sepoliaClient.call({ account: account.address, to, data, value }); // throws on revert
      let hash: Hex;
      try {
        hash = await wallet.sendTransaction({ to, data, value });
      } catch (err) {
        if (!isNonceError(err)) throw err;
        hash = await wallet.sendTransaction({ to, data, value }); // retry once
      }
      const receipt = await sepoliaClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error(`${step} reverted (${hash}).`);
      txs.push({ step, hash, link: `https://sepolia.etherscan.io/tx/${hash}` });
    };

    const owner = await sepoliaClient.readContract({ address: ns.registry, abi: registryAbi, functionName: "findOwner", args: [input.label] });
    if (owner !== zeroAddress && getAddress(owner) !== getAddress(input.owner)) {
      throw new Error("That name was just taken. Pick another one.");
    }
    if (owner === zeroAddress) {
      const salt = resolverSalt(name, input.owner, input.agent);
      const resolver = await predictProxy(account.address, salt);
      const code = await sepoliaClient.getCode({ address: resolver });
      if (!code || code === "0x") {
        const url = (await text(parentName, "url")) ?? null;
        await sendStep(
          `Set up ${name}'s own records (resolver ${resolver})`,
          V2.verifiableFactory,
          encodeFunctionData({
            abi: factoryAbi,
            functionName: "deployProxy",
            args: [V2.permissionedResolverImpl, salt, resolverInit(name, input.owner, input.agent, input.maxPerRun, url)],
          }),
        );
      }
      await sendStep(
        `Register ${name} to ${input.owner}`,
        ns.registry,
        encodeFunctionData({
          abi: registryAbi,
          functionName: "register",
          args: [input.label, input.owner, zeroAddress, resolver, USER_NAME_ROLES, ns.expiry],
        }),
      );
    }
    const gas = await sepoliaClient.getBalance({ address: input.agent });
    if (gas < AGENT_GAS / BigInt(2)) {
      await sendStep("Give the agent a little Sepolia ETH for its ENS record", input.agent, "0x", AGENT_GAS);
    }
    return txs;
  });
}

export const ensAppUrl = (name: string) => `https://sepolia.app.ens.domains/${name}`;
