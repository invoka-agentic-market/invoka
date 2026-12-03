import { parseAbi } from "viem";

// Fragments of the ENSv2 contracts we call (from ensdomains/contracts-v2 Sepolia deployments).
export const permissionedResolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
]);

export const ethRegistryAbi = parseAbi([
  "function findTokenId(string label) view returns (uint256)",
  "function findOwner(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function setResolver(uint256 anyId, address resolver)",
]);

export const verifiableFactoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)",
]);

/** Permissioned Resolver role bits (https://docs.ens.domains/ensv2/permissioned-resolver). */
export const ROLE_SET_TEXT = 1n << 4n;
/** Every role plus its admin role, as in the ENS docs examples. */
export const ALL_ROLES = BigInt("0x" + "1".repeat(64));
