/**
 * ENS side of third-party services (Sepolia, ENSv2). Server-only.
 *
 * Names are <label>.market.<parent>. market.<parent> has its own subname registry, in which the
 * server's registrar wallet (ENS_REGISTRAR_KEY, the same hot wallet as agents.<parent>) holds only
 * ROLE_REGISTRAR, and its own resolver, on which the registrar may set only one record: the roster
 * `xyz.invoka.services` of market.<parent>. It holds no role on <parent>'s registry or resolver, so
 * it can never touch the first-party roster or records. Set up once by the owner with
 * `pnpm --dir ens market --send` (ens/src/market.ts).
 *
 * Each listed name gets its own Permissioned Resolver, set up in one transaction
 * (VerifiableFactory.deployProxy + initialize): the seller's wallet holds every role and the records
 * are written during initialize. The registrar keeps no role on it, so after listing only the
 * seller can change the price, payee or endpoint. Same steps as `pnpm --dir ens list-service`.
 */
import {
  concat,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getCreate2Address,
  http,
  keccak256,
  namehash,
  parseAbi,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { normalize, packetToBytes } from "viem/ens";
import { toHex } from "viem";
import { ensClient, parentName, readText, SERVICE_KEYS, type ServiceEntry } from "@/lib/ens";
import {
  MARKET_LABEL,
  PAYMENT,
  RECORD_PREFIX,
  SELLER_KIND_KEY,
  SERVICES_KEY,
  SOURCE_KEY,
  addToRoster,
  parseRoster,
  removeFromRoster,
  runEndpoint,
  sellerRecords,
  type Listing,
} from "@/lib/market/listing";

export const MARKET_NAME = `${MARKET_LABEL}.${parentName}`;
export const marketNameOf = (label: string) => `${label}.${MARKET_NAME}`;

const V2 = {
  ethRegistry: getAddress("0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4"),
  verifiableFactory: getAddress("0xda70306c98e97ece36f997a21368e53298572991"),
  permissionedResolverImpl: getAddress("0x115eb53f0c60696633855f90b138178fb40b2b2c"),
};
const BASE_COIN = BigInt(0x80000000) | BigInt(PAYMENT.chain);
const ALL_ROLES = BigInt("0x" + "1".repeat(64));
const ROLE_SET_TEXT_ADMIN = BigInt(1 << 4) << BigInt(128);
/** Token roles the seller gets on their name: they may point it at another resolver. */
const USER_NAME_ROLES = (BigInt(1) << BigInt(24)) | (BigInt(1) << BigInt(152));

const registryAbi = parseAbi([
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
]);
export const resolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setData(bytes name, string key, bytes value)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
]);
const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function proxyLogic() view returns (address)",
]);

const rpc = () => http(process.env.RPC_URL || undefined, { timeout: 20_000, retryCount: 1 });
const dnsEncode = (name: string): Hex => toHex(packetToBytes(normalize(name)));

// ---------------------------------------------------------------- the namespace

export interface MarketNamespace {
  registry: Address;
  resolver: Address;
  expiry: bigint;
}

let cached: { at: number; ns: MarketNamespace } | null = null;
/** market.<parent>'s registry and resolver, read on chain; null when the owner has not set it up. */
export async function marketNamespace(): Promise<MarketNamespace | null> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.ns;
  const [parentLabel, tld] = parentName.split(".");
  if (tld !== "eth") return null;
  const parentRegistry = await ensClient.readContract({ address: V2.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [parentLabel] });
  if (parentRegistry === zeroAddress) return null;
  const [registry, resolver, expiry] = await Promise.all([
    ensClient.readContract({ address: parentRegistry, abi: registryAbi, functionName: "getSubregistry", args: [MARKET_LABEL] }),
    ensClient.readContract({ address: parentRegistry, abi: registryAbi, functionName: "getResolver", args: [MARKET_LABEL] }),
    ensClient.readContract({ address: parentRegistry, abi: registryAbi, functionName: "findExpiry", args: [MARKET_LABEL] }),
  ]);
  if (registry === zeroAddress || resolver === zeroAddress) return null;
  const ns = { registry: getAddress(registry), resolver: getAddress(resolver), expiry: BigInt(expiry) };
  cached = { at: Date.now(), ns };
  return ns;
}

export async function readRoster(): Promise<string[]> {
  return parseRoster(await readText(MARKET_NAME, SERVICES_KEY));
}

/** Owner of <label>.market.<parent>, or null when it is free. Throws when ENS cannot be read. */
export async function sellerOwner(label: string, ns?: MarketNamespace | null): Promise<Address | null> {
  const n = ns ?? (await marketNamespace());
  if (!n) throw new Error(`${MARKET_NAME} is not set up on ENS.`);
  const owner = await ensClient.readContract({ address: n.registry, abi: registryAbi, functionName: "findOwner", args: [label] });
  return owner === zeroAddress ? null : getAddress(owner);
}

/** The resolver of a listed name (the seller's own). */
export async function sellerResolver(label: string): Promise<Address | null> {
  const ns = await marketNamespace();
  if (!ns) return null;
  const r = await ensClient.readContract({ address: ns.registry, abi: registryAbi, functionName: "getResolver", args: [label] });
  return r === zeroAddress ? null : getAddress(r);
}

// ---------------------------------------------------------------- discovery

export interface MarketService extends ServiceEntry {
  thirdParty: true;
  /** The wallet that owns the name (the seller). */
  seller: Address | null;
  /** The seller's primary ENS name on Sepolia, if any. */
  sellerEns: string | null;
  /** Where the buyer agent POSTs {"input": ...}. */
  endpoint: string | null;
  /** First-party hashes are compared with the running code; a seller's hash is only declared. */
  codeStatus: "self-declared" | "none";
  source: string | null;
}

const MARKET_KEYS = [...SERVICE_KEYS, "agent-endpoint[a2a]", SOURCE_KEY, SELLER_KIND_KEY];

function parseJson<T>(value: string | null | undefined): T | null {
  try {
    return value ? (JSON.parse(value) as T) : null;
  } catch {
    return null;
  }
}

/** One listed service, read from ENS. Null when it is not listable (missing price, run URL or address). */
export async function readMarketService(label: string, ns?: MarketNamespace | null): Promise<MarketService | null> {
  const name = marketNameOf(label);
  const [values, owner, address] = await Promise.all([
    Promise.all(MARKET_KEYS.map((k) => readText(name, k))),
    sellerOwner(label, ns).catch(() => null),
    ensClient.getEnsAddress({ name: normalize(name) }).catch(() => null),
  ]);
  const records = Object.fromEntries(MARKET_KEYS.map((k, i) => [k, values[i]]));
  const endpoint = runEndpoint(records[`${RECORD_PREFIX}.service`]);
  const price = records[`${RECORD_PREFIX}.price`] || null;
  if (!owner || !endpoint || !price || !address) return null;
  const sellerEns = await ensClient.getEnsName({ address: owner }).catch(() => null);
  return {
    name,
    label,
    onEns: true,
    records,
    manifest: null,
    address: getAddress(address),
    price,
    payment: parseJson<ServiceEntry["payment"]>(records[`${RECORD_PREFIX}.payment`]),
    payeeMismatch: false,
    trackRecord: null,
    codeMatchesEns: null,
    thirdParty: true,
    seller: owner,
    sellerEns: sellerEns ?? null,
    endpoint,
    codeStatus: records[`${RECORD_PREFIX}.code`] ? "self-declared" : "none",
    source: records[SOURCE_KEY] || null,
  };
}

/** Every listed third-party service. Empty when market.<parent> is not set up. */
export async function listMarketServices(): Promise<{ market: string; ready: boolean; services: MarketService[] }> {
  let ns: MarketNamespace | null = null;
  try {
    ns = await marketNamespace();
  } catch {
    ns = null;
  }
  if (!ns) return { market: MARKET_NAME, ready: false, services: [] };
  const labels = await readRoster();
  const found = await Promise.all(labels.map((l) => readMarketService(l, ns).catch(() => null)));
  return { market: MARKET_NAME, ready: true, services: found.filter((s): s is MarketService => s !== null) };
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
export const marketRegistrarConfigured = () => registrarAccount() !== null;

/**
 * Salt of a seller's resolver: keccak256("InvokaSellerResolver", namehash, owner, records hash).
 * The records are part of it, so a listing retried with other values gets a fresh resolver
 * instead of one left with the old values (the registrar cannot change records after deploying).
 */
export function sellerResolverSalt(name: string, owner: Address, records: Record<string, string>): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "bytes32" }],
        [keccak256(stringToHex("InvokaSellerResolver")), namehash(normalize(name)), owner, keccak256(stringToHex(JSON.stringify(records)))],
      ),
    ),
  );
}

async function predictProxy(deployer: Address, salt: bigint): Promise<Address> {
  const proxyLogic = await ensClient.readContract({ address: V2.verifiableFactory, abi: factoryAbi, functionName: "proxyLogic" });
  const outerSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [deployer, salt]));
  const initCode = concat(["0x3d604d80600a3d3981f3363d3d373d3d3d363d73", proxyLogic, "0x5af43d82803e903d91602b57fd5bf3", outerSalt]);
  return getCreate2Address({ from: V2.verifiableFactory, salt: outerSalt, bytecodeHash: keccak256(initCode) });
}

/** ERC-7930 address of USDC on Base Sepolia (ENSIP-31 payment preference), as for the agents. */
const paymentPreference = (): Hex => `0x0001000003014a3414${PAYMENT.token.slice(2).toLowerCase()}`;

/** The resolver calls that write a listing's records for `name` (initialize, or the seller's multicall). */
export function recordCalls(name: string, listing: Listing, records: Record<string, string>): Hex[] {
  const n = dnsEncode(name);
  return [
    encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [n, BigInt(60), listing.payee] }),
    encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [n, BASE_COIN, listing.payee] }),
    encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [n, "payment-preference", paymentPreference()] }),
    ...Object.entries(records).map(([key, value]) =>
      encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [n, key, value] })),
  ];
}

/** Keys a listing may have set before, cleared on update when the new listing leaves them out. */
const OPTIONAL_KEYS = ["agent-endpoint[mcp]", "agent-endpoint[a2a]", `${RECORD_PREFIX}.code`, SOURCE_KEY];

/** The seller's own update: one multicall on their resolver, signed in their wallet. */
export function updateCall(name: string, listing: Listing, records: Record<string, string>): Hex {
  const n = dnsEncode(name);
  const clears = OPTIONAL_KEYS.filter((k) => !(k in records)).map((key) =>
    encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [n, key, ""] }));
  return encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [[...recordCalls(name, listing, records), ...clears]] });
}

/** The seller's own delisting from ENS: clear price and run URL (discovery then skips the name). */
export function clearCall(name: string): Hex {
  const n = dnsEncode(name);
  const keys = [`${RECORD_PREFIX}.price`, `${RECORD_PREFIX}.service`, "agent-context"];
  return encodeFunctionData({
    abi: resolverAbi,
    functionName: "multicall",
    args: [keys.map((key) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [n, key, ""] }))],
  });
}

function resolverInit(name: string, owner: Address, listing: Listing, records: Record<string, string>): Hex {
  return encodeFunctionData({
    abi: resolverAbi,
    functionName: "initialize",
    args: [
      [{ account: owner, roleBitmap: ALL_ROLES }, { account: V2.verifiableFactory, roleBitmap: ROLE_SET_TEXT_ADMIN }],
      [
        ...recordCalls(name, listing, records),
        // initialize runs as the factory: it gives back the admin role it held for the setup.
        encodeFunctionData({ abi: resolverAbi, functionName: "revokeRootRoles", args: [ROLE_SET_TEXT_ADMIN, V2.verifiableFactory] }),
      ],
    ],
  });
}

let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}
const isNonceError = (err: unknown) => /nonce/i.test(err instanceof Error ? err.message : String(err));

export interface ListingTx {
  step: string;
  hash: Hex;
  link: string;
}

function registrarWallet() {
  const account = registrarAccount();
  if (!account) throw new Error("ENS_REGISTRAR_KEY is not set.");
  return { account, wallet: createWalletClient({ account, chain: sepolia, transport: rpc() }) };
}

function stepSender(txs: ListingTx[]) {
  const { account, wallet } = registrarWallet();
  return async (step: string, to: Address, data: Hex) => {
    await ensClient.call({ account: account.address, to, data }); // throws on revert
    let hash: Hex;
    try {
      hash = await wallet.sendTransaction({ to, data });
    } catch (err) {
      if (!isNonceError(err)) throw err;
      hash = await wallet.sendTransaction({ to, data });
    }
    const receipt = await ensClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`${step} reverted (${hash}).`);
    txs.push({ step, hash, link: `https://sepolia.etherscan.io/tx/${hash}` });
  };
}

async function writeRoster(ns: MarketNamespace, change: (current: string | null) => string, send: ReturnType<typeof stepSender>, step: string) {
  const current = await readText(MARKET_NAME, SERVICES_KEY);
  const next = change(current);
  if (next === (current ?? "")) return;
  await send(step, ns.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsEncode(MARKET_NAME), SERVICES_KEY, next] }));
}

/**
 * List a service: register <label>.market.<parent> to the seller with its own resolver and records,
 * then add the label to the roster. Each step is skipped when already done, so a listing that
 * stopped half-way resumes. When the seller already owns the name, only the roster is updated (the
 * records are theirs to change, see updateCall).
 */
export function registerSellerName(input: { listing: Listing; owner: Address }): Promise<ListingTx[]> {
  return oneAtATime(async () => {
    const ns = await marketNamespace();
    if (!ns) throw new Error(`${MARKET_NAME} is not set up on ENS.`);
    const { account } = registrarWallet();
    const txs: ListingTx[] = [];
    const send = stepSender(txs);
    const { listing } = input;
    const name = marketNameOf(listing.label);
    const owner = await sellerOwner(listing.label, ns);
    if (owner && owner !== getAddress(input.owner)) throw new Error("That name was just taken. Pick another one.");
    if (!owner) {
      const records = sellerRecords(listing, MARKET_NAME);
      const salt = sellerResolverSalt(name, input.owner, records);
      const resolver = await predictProxy(account.address, salt);
      const code = await ensClient.getCode({ address: resolver });
      if (!code || code === "0x") {
        await send(
          `Set up ${name}'s own records (resolver ${resolver}, owned by the seller)`,
          V2.verifiableFactory,
          encodeFunctionData({
            abi: factoryAbi,
            functionName: "deployProxy",
            args: [V2.permissionedResolverImpl, salt, resolverInit(name, input.owner, listing, records)],
          }),
        );
      }
      await send(
        `Register ${name} to ${input.owner}`,
        ns.registry,
        encodeFunctionData({ abi: registryAbi, functionName: "register", args: [listing.label, input.owner, zeroAddress, resolver, USER_NAME_ROLES, ns.expiry] }),
      );
    }
    await writeRoster(ns, (c) => addToRoster(c, listing.label), send, `Add ${listing.label} to ${MARKET_NAME}'s ${SERVICES_KEY}`);
    return txs;
  });
}

/** Take a label off the roster (the name stays the seller's). */
export function delistLabel(label: string): Promise<ListingTx[]> {
  return oneAtATime(async () => {
    const ns = await marketNamespace();
    if (!ns) throw new Error(`${MARKET_NAME} is not set up on ENS.`);
    const txs: ListingTx[] = [];
    await writeRoster(ns, (c) => removeFromRoster(c, label), stepSender(txs), `Remove ${label} from ${MARKET_NAME}'s ${SERVICES_KEY}`);
    return txs;
  });
}

/** How many listed names this wallet owns (for the per-wallet limit). */
export async function listingsOf(wallet: string): Promise<string[]> {
  const ns = await marketNamespace();
  if (!ns) return [];
  const labels = await readRoster();
  const owners = await Promise.all(labels.map((l) => sellerOwner(l, ns).catch(() => null)));
  return labels.filter((_, i) => owners[i]?.toLowerCase() === wallet.toLowerCase());
}
