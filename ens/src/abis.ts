import { parseAbi } from "viem";

// Errors of the ENSv2 registry and resolver, so reverts decode to readable names.
const ensV2Errors = [
  "error EACCannotGrantRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACInvalidRoleBitmap(uint256 roleBitmap)",
  "error EACRootResourceNotAllowed()",
  "error UnsupportedResolverProfile(bytes4 selector)",
  "error InvalidEVMAddress(bytes addressBytes)",
  "error InvalidRecord()",
  "error DNSDecodingFailed(bytes dns)",
  "error CannotSetPastExpiry(uint64 expiry)",
  "error InvalidOwner()",
  "error LabelAlreadyRegistered(string label)",
  "error LabelAlreadyReserved(string label)",
  "error LabelExpired(uint256 tokenId)",
] as const;

// Fragments of the ENSv2 contracts we call (ensdomains/contracts-v2, Sepolia deployment of 2026-10-01).
export const permissionedResolverAbi = parseAbi([
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setData(bytes name, string key, bytes value)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function decodeSetter(bytes setter) pure returns (bytes arg, uint256 resource, uint256 roleBitmap)",
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  ...ensV2Errors,
]);

export const ethRegistryAbi = parseAbi([
  "function findTokenId(string label) view returns (uint256)",
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function getResolver(string label) view returns (address)",
  "function getSubregistry(string label) view returns (address)",
  "function hasRoles(uint256 anyId, uint256 roleBitmap, address account) view returns (bool)",
  "function setResolver(uint256 anyId, address resolver)",
  "function setSubregistry(uint256 anyId, address registry)",
  ...ensV2Errors,
]);

/** A per-name subname registry (UserRegistry proxy). */
export const userRegistryAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function setParent(address parent, string label)",
  "function getParent() view returns (address parent, string label)",
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function getResolver(string label) view returns (address)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function findTokenId(string label) view returns (uint256)",
  "function getResource(uint256 anyId) view returns (uint256)",
  "function getSubregistry(string label) view returns (address)",
  "function setResolver(uint256 anyId, address resolver)",
  ...ensV2Errors,
]);

/** Subname registry roles (contracts-v2 RegistryRolesLib). */
export const ROLE_REGISTRAR = 1n << 0n;
export const ROLE_SET_RESOLVER = 1n << 24n;
export const ROLE_SET_RESOLVER_ADMIN = ROLE_SET_RESOLVER << 128n;

export const verifiableFactoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function proxyLogic() view returns (address)",
  "event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)",
]);

/** Universal Resolver: resolve(name, call) runs a resolver profile call for a DNS-encoded name. */
export const universalResolverAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes, address)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
]);

/** Resolver read profiles (ENSIP-1, -5, -9, -24). */
export const profileAbi = parseAbi([
  "function addr(bytes32 node) view returns (address)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
]);

/** ERC-8004 Identity Registry (erc-8004/erc-8004-contracts, v2.0.0). */
export const identityRegistryAbi = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
]);

/** Permissioned Resolver role bits (https://docs.ens.domains/ensv2/permissioned-resolver). */
export const ROLE_SET_TEXT = 1n << 4n;
export const ROLE_SET_TEXT_ADMIN = ROLE_SET_TEXT << 128n;
/** Every role plus its admin role, as in the ENS docs examples. */
export const ALL_ROLES = BigInt("0x" + "1".repeat(64));
