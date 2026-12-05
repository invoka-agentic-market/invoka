/**
 * Write side: put every service on ENS as a subname of the parent name.
 *
 * Records are written on the parent's Permissioned Resolver. In ENSv2 a resolver
 * can hold records for subnames that are not registered as tokens, so
 * `gcms-profile.invoka.eth` resolves with no extra registration step.
 */
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { normalize, packetToBytes } from "viem/ens";
import {
  ALL_ROLES,
  ROLE_SET_TEXT,
  ethRegistryAbi,
  permissionedResolverAbi,
  verifiableFactoryAbi,
} from "./abis.js";
import { SEPOLIA_V2, apiUrl, chain, defaultParent, explorerTx, publicClient, walletClient } from "./config.js";
import { readText } from "./discovery.js";
import { logTx } from "./plan.js";

export interface RecordSet {
  chain: string;
  parent: { name: string; records: Record<string, string> };
  services: { name: string; records: Record<string, string>; address?: string | null }[];
  /** Agents that are not services, e.g. the buyer agent that pays them. */
  agents?: { name: string; records: Record<string, string>; address?: string | null }[];
}

const dnsEncode = (name: string): Hex => toHex(packetToBytes(normalize(name)));
/** Pseudo-key used in change lists for the ETH address record (coin type 60). */
const ADDR_KEY = "addr";

async function readAddress(name: string): Promise<string | null> {
  try {
    return (await publicClient.getEnsAddress({ name: normalize(name) })) ?? null;
  } catch {
    return null;
  }
}

/** The records the API wants on ENS (GET /ens/records). */
export async function fetchRecordSet(): Promise<RecordSet> {
  const res = await fetch(`${apiUrl}/ens/records`);
  if (!res.ok) throw new Error(`GET ${apiUrl}/ens/records failed: ${res.status}`);
  return (await res.json()) as RecordSet;
}

async function parentResolver(parent: string): Promise<Address> {
  if (process.env.RESOLVER_ADDRESS) return getAddress(process.env.RESOLVER_ADDRESS);
  const resolver = await publicClient.getEnsResolver({ name: normalize(parent) });
  if (!resolver || resolver === zeroAddress) throw new Error(`${parent} has no resolver. Run: pnpm setup-resolver`);
  return resolver;
}

/** Write only the records that differ from what is on chain. */
export async function publish({ dryRun = false } = {}): Promise<void> {
  const set = await fetchRecordSet();
  const parent = set.parent.name;
  if (parent !== defaultParent) {
    throw new Error(`API publishes for ${parent} but ENS_PARENT_NAME is ${defaultParent}.`);
  }

  const wanted = [set.parent, ...set.services, ...(set.agents ?? [])];
  const changes: { name: string; key: string; value: string }[] = [];
  for (const { name, records } of wanted) {
    for (const [key, value] of Object.entries(records)) {
      if (((await readText(name, key)) ?? "") !== value) changes.push({ name, key, value });
    }
  }
  // addr records: who gets paid (services) or who pays (the buyer agent's account).
  for (const { name, address } of [...set.services, ...(set.agents ?? [])]) {
    if (!address) continue;
    if ((await readAddress(name))?.toLowerCase() !== address.toLowerCase()) {
      changes.push({ name, key: ADDR_KEY, value: getAddress(address) });
    }
  }

  console.log(`${changes.length} record(s) to write on ${chain.name}:`);
  for (const c of changes) console.log(`  ${c.name}  ${c.key} = ${c.value.slice(0, 90)}`);
  if (changes.length === 0 || dryRun) return;

  const wallet = walletClient();
  const resolver = await parentResolver(parent);
  const allowed = await publicClient.readContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "hasRootRoles",
    args: [ROLE_SET_TEXT, wallet.account.address],
  });
  if (!allowed) {
    throw new Error(
      `${wallet.account.address} cannot set text on resolver ${resolver}. ` +
        "Use the wallet that owns the name, or run pnpm setup-resolver.",
    );
  }

  const calls = changes.map((c) =>
    c.key === ADDR_KEY
      ? encodeFunctionData({
          abi: permissionedResolverAbi,
          functionName: "setAddress",
          args: [dnsEncode(c.name), 60n, c.value as Hex],
        })
      : encodeFunctionData({
          abi: permissionedResolverAbi,
          functionName: "setText",
          args: [dnsEncode(c.name), c.key, c.value],
        }),
  );
  // Several smaller transactions keep each one well under the block gas limit.
  for (let i = 0; i < calls.length; i += 20) {
    const hash = await wallet.writeContract({
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "multicall",
      args: [calls.slice(i, i + 20)],
    });
    console.log(`tx ${explorerTx(hash)}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    logTx(parent, `publish-records: resolver multicall, ${calls.slice(i, i + 20).length} records`, hash, receipt.blockNumber, receipt.status);
  }

  const failed = [];
  for (const c of changes) {
    const now = c.key === ADDR_KEY ? await readAddress(c.name) : await readText(c.name, c.key);
    if (now?.toLowerCase() !== c.value.toLowerCase()) failed.push(c);
  }
  console.log(
    failed.length === 0
      ? "All records resolve through ENS."
      : `${failed.length} record(s) do not resolve yet: ${failed.map((f) => `${f.name} ${f.key}`).join(", ")}`,
  );
}

/**
 * One-time: give the parent .eth name its own Permissioned Resolver, owned by
 * this wallet, deployed through the ENS VerifiableFactory.
 */
export async function setupResolver(): Promise<void> {
  if (chain.id !== 11155111) throw new Error("setup-resolver only knows the Sepolia ENSv2 addresses.");
  const parts = defaultParent.split(".");
  if (parts.length !== 2 || parts[1] !== "eth") {
    throw new Error(`setup-resolver expects a second-level .eth name, got ${defaultParent}.`);
  }
  const label = parts[0];
  const wallet = walletClient();
  const me = wallet.account.address;

  const owner = await publicClient.readContract({
    address: SEPOLIA_V2.ethRegistry,
    abi: ethRegistryAbi,
    functionName: "findOwner",
    args: [label],
  });
  if (getAddress(owner) !== getAddress(me)) {
    throw new Error(`${defaultParent} is owned by ${owner}, not ${me}. Register it at https://sepolia.app.ens.domains`);
  }

  const salt = BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }],
        [keccak256(toHex("OwnedResolver")), me, BigInt(Date.now())],
      ),
    ),
  );
  const init = encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "initialize",
    args: [[{ account: me, roleBitmap: ALL_ROLES }], []],
  });
  const deployHash = await wallet.writeContract({
    address: SEPOLIA_V2.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "deployProxy",
    args: [SEPOLIA_V2.permissionedResolverImpl, salt, init],
  });
  console.log(`deploy resolver: ${explorerTx(deployHash)}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
  logTx(defaultParent, "setup-resolver: deploy the parent's Permissioned Resolver", deployHash, receipt.blockNumber, receipt.status);
  const [deployed] = parseEventLogs({ abi: verifiableFactoryAbi, logs: receipt.logs, eventName: "ProxyDeployed" });
  if (!deployed) throw new Error("No ProxyDeployed event in the receipt.");
  const resolver = deployed.args.proxyAddress;
  console.log(`resolver: ${resolver}`);

  const tokenId = await publicClient.readContract({
    address: SEPOLIA_V2.ethRegistry,
    abi: ethRegistryAbi,
    functionName: "findTokenId",
    args: [label],
  });
  const setHash = await wallet.writeContract({
    address: SEPOLIA_V2.ethRegistry,
    abi: ethRegistryAbi,
    functionName: "setResolver",
    args: [tokenId, resolver],
  });
  console.log(`set resolver on ${defaultParent}: ${explorerTx(setHash)}`);
  const setReceipt = await publicClient.waitForTransactionReceipt({ hash: setHash });
  logTx(defaultParent, `setup-resolver: set ${defaultParent}'s resolver to ${resolver}`, setHash, setReceipt.blockNumber, setReceipt.status);
  console.log("Done. Now run: pnpm publish-records");
}
