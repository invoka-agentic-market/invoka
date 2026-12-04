/**
 * ENSv2 helpers for the agent fleet under the parent name:
 * ERC-7930 interoperable addresses, ENSIP-11/-24/-25/-31 record keys, the subname
 * registry address, and reads through the Universal Resolver.
 */
import {
  bytesToHex,
  concat,
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getCreate2Address,
  hexToBytes,
  keccak256,
  namehash,
  parseAbi,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { normalize, packetToBytes } from "viem/ens";
import {
  ethRegistryAbi,
  identityRegistryAbi,
  permissionedResolverAbi,
  universalResolverAbi,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "./abis.js";
import { ERC8004_SEPOLIA, RECORD_PREFIX, SEPOLIA_V2, chain, publicClient } from "./config.js";

export const dnsEncode = (name: string): Hex => toHex(packetToBytes(normalize(name)));

export function requireSepolia(): void {
  if (chain.id !== 11155111) throw new Error("These ENSv2 steps only know the Sepolia deployment (ENS_CHAIN=sepolia).");
}

// ---------------------------------------------------------------- ERC-7930 / ENSIP-11

/** ERC-7930 Interoperable Address (v1, eip155). Without an address it names the chain (its native asset). */
export function interopAddress(chainId: number | bigint, address?: string): Hex {
  let ref = BigInt(chainId).toString(16);
  if (ref.length % 2) ref = `0${ref}`;
  const target = address ? getAddress(address).slice(2).toLowerCase() : "";
  const byte = (n: number) => n.toString(16).padStart(2, "0");
  return `0x00010000${byte(ref.length / 2)}${ref}${byte(target.length / 2)}${target}`;
}

export interface InteropEntry {
  chainId: bigint;
  address: Address | null;
}

/** Parse concatenated ERC-7930 entries (an ENSIP-31 record). Null if any entry is malformed. */
export function parseInteropList(value: Hex): InteropEntry[] | null {
  const b = hexToBytes(value);
  const out: InteropEntry[] = [];
  let i = 0;
  while (i < b.length) {
    if (i + 5 > b.length) return null;
    const version = (b[i] << 8) | b[i + 1];
    const chainType = (b[i + 2] << 8) | b[i + 3];
    const refLen = b[i + 4];
    i += 5;
    if (version !== 1 || chainType !== 0 || refLen === 0 || i + refLen + 1 > b.length) return null;
    const chainId = BigInt(bytesToHex(b.slice(i, i + refLen)));
    i += refLen;
    const addrLen = b[i];
    i += 1;
    if ((addrLen !== 0 && addrLen !== 20) || i + addrLen > b.length) return null;
    out.push({ chainId, address: addrLen ? getAddress(bytesToHex(b.slice(i, i + addrLen))) : null });
    i += addrLen;
  }
  return out;
}

/** ENSIP-11 coin type of an EVM chain (0x80000000 | chainId). */
export const evmCoinType = (chainId: number | bigint): bigint => 0x80000000n | BigInt(chainId);

// ---------------------------------------------------------------- record keys

/** ENSIP-31: accepted payment assets and preferred chains, an ENSIP-24 data record. */
export const PAYMENT_PREFERENCE_KEY = "payment-preference";
/** Text record the buyer agent writes itself (Enhanced Access Control delegation). */
export const LAST_PURCHASE_KEY = `${RECORD_PREFIX}.last-purchase`;

/** ERC-8004 agentRegistry id: eip155:<chainId>:<registry>. */
export const AGENT_REGISTRY = `eip155:${ERC8004_SEPOLIA.chainId}:${ERC8004_SEPOLIA.identityRegistry}`;

/** ENSIP-25 key linking a name to its ERC-8004 entry: agent-registration[<ERC-7930 registry>][<agentId>]. */
export function agentRegistrationKey(agentId: bigint | number): string {
  return `agent-registration[${interopAddress(ERC8004_SEPOLIA.chainId, ERC8004_SEPOLIA.identityRegistry)}][${agentId}]`;
}

// ---------------------------------------------------------------- subname registry

/** Salt the ENS docs use for a name's subname registry: keccak256("UserRegistry", namehash, version). */
export function userRegistrySalt(name: string, version = 0n): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
        [keccak256(stringToHex("UserRegistry")), namehash(normalize(name)), version],
      ),
    ),
  );
}

/** Address a VerifiableFactory proxy will get (docs.ens.domains/ensv2/verifiable-factory). */
export async function predictProxyAddress(deployer: Address, salt: bigint): Promise<Address> {
  const factory = getAddress(SEPOLIA_V2.verifiableFactory);
  const proxyLogic = await publicClient.readContract({
    address: factory,
    abi: verifiableFactoryAbi,
    functionName: "proxyLogic",
  });
  const outerSalt = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [deployer, salt]));
  const initCode = concat([
    "0x3d604d80600a3d3981f3363d3d373d3d3d363d73",
    proxyLogic,
    "0x5af43d82803e903d91602b57fd5bf3",
    outerSalt,
  ]);
  return getCreate2Address({ from: factory, salt: outerSalt, bytecodeHash: keccak256(initCode) });
}

// ---------------------------------------------------------------- reads through the Universal Resolver

const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);
const addrAbi = parseAbi(["function addr(bytes32 node, uint256 coinType) view returns (bytes)"]);

export type ProfileRead =
  | { kind: "text"; key: string }
  | { kind: "addr"; coinType: bigint }
  | { kind: "data"; key: string };

export function readLabel(read: ProfileRead): string {
  if (read.kind === "addr") return read.coinType === 60n ? "addr" : `addr(${read.coinType})`;
  return read.kind === "data" ? `data:${read.key}` : read.key;
}

/** calldata for UR.resolve(name, profileCall). */
export function resolveCalldata(name: string, read: ProfileRead): Hex {
  const node = namehash(normalize(name));
  const inner =
    read.kind === "text"
      ? encodeFunctionData({ abi: textAbi, functionName: "text", args: [node, read.key] })
      : read.kind === "data"
        ? encodeFunctionData({ abi: dataAbi, functionName: "data", args: [node, read.key] })
        : encodeFunctionData({ abi: addrAbi, functionName: "addr", args: [node, read.coinType] });
  return encodeFunctionData({ abi: universalResolverAbi, functionName: "resolve", args: [dnsEncode(name), inner] });
}

/** Decode a UR.resolve result into a string ("" when unset). Addresses come back checksummed. */
export function decodeResolved(read: ProfileRead, result: Hex): string {
  const [inner] = decodeFunctionResult({ abi: universalResolverAbi, functionName: "resolve", data: result });
  if (read.kind === "text") return decodeFunctionResult({ abi: textAbi, functionName: "text", data: inner });
  const bytes =
    read.kind === "data"
      ? decodeFunctionResult({ abi: dataAbi, functionName: "data", data: inner })
      : decodeFunctionResult({ abi: addrAbi, functionName: "addr", data: inner });
  if (bytes === "0x") return "";
  return read.kind === "addr" && bytes.length === 42 ? getAddress(bytes) : bytes;
}

export async function readProfile(name: string, read: ProfileRead): Promise<string> {
  try {
    const data = await publicClient.call({ to: getAddress(SEPOLIA_V2.universalResolver), data: resolveCalldata(name, read) });
    return data.data ? decodeResolved(read, data.data) : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- revert messages

const errorAbi = [
  ...permissionedResolverAbi,
  ...ethRegistryAbi,
  ...userRegistryAbi,
  ...identityRegistryAbi,
  ...parseAbi(["error Error(string message)"]),
].filter((x) => x.type === "error");

/** A readable reason from revert data (ENSv2 custom errors or Error(string)). */
export function revertReason(data: Hex | undefined, fallback = "reverted"): string {
  if (!data || data === "0x") return fallback;
  try {
    const decoded = decodeErrorResult({ abi: errorAbi, data });
    return `${decoded.errorName}(${(decoded.args ?? []).map(String).join(", ")})`;
  } catch {
    return `${fallback} ${data.slice(0, 10)}`;
  }
}
