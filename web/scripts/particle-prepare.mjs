import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import { basicFactorySendGasLimit, getOfficialBasicMint, resolveOfficialNetwork } from "@bloxchain/sdk";
import { encodeFunctionData, getAddress, keccak256, parseAbi, stringToHex, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";

const [command, ...args] = process.argv.slice(2);
const distinct = (addresses) => new Set(addresses).size === addresses.length && !addresses.includes(zeroAddress);
const network = resolveOfficialNetwork(official, baseSepolia.id);
const { factory } = getOfficialBasicMint(network);

if (command === "mint" && args.length === 3) {
  const [owner, broadcaster, recovery] = args.map(getAddress);
  if (!distinct([owner, broadcaster, recovery])) throw new Error("Specify three distinct testnet role addresses.");
  const abi = parseAbi(["function cloneBlox(address owner,address broadcaster,address recovery,uint256 delay) returns (address)"]);
  const data = encodeFunctionData({ abi, functionName: "cloneBlox", args: [owner, broadcaster, recovery, 86400n] });
  console.log(JSON.stringify({ chainId: baseSepolia.id, from: owner, to: factory, data, gasLimit: basicFactorySendGasLimit(network).toString() }, null, 2));
} else if (command === "request" && args.length === 3) {
  const [account, recipient] = args.slice(0, 2).map(getAddress);
  const value = /^\d{1,15}$/.test(args[2]) ? BigInt(args[2]) : 0n;
  if (!distinct([account, recipient]) || value <= 0n || value > 300000000000000n) {
    throw new Error("Specify a distinct testnet account and payee, with quote wei within the demo cap.");
  }
  const abi = parseAbi(["function executeWithTimeLock(address,uint256,bytes4,bytes,uint256,bytes32) returns (uint256)"]);
  const data = encodeFunctionData({
    abi, functionName: "executeWithTimeLock",
    args: [recipient, value, "0xd8cb519d", "0x", 100000n, keccak256(stringToHex("NATIVE_TRANSFER"))],
  });
  console.log(JSON.stringify({ chainId: baseSepolia.id, to: account, data, requestedValueWei: value.toString(), value: "0" }, null, 2));
} else {
  console.error("Usage: particle-prepare.mjs mint OWNER BROADCASTER RECOVERY | request ACCOUNT PAYEE QUOTE_WEI");
  process.exitCode = 1;
}
