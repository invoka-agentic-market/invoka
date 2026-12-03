import official from "@bloxchain/contracts/official-deployed-addresses.json";
import { getOfficialBasicMint, resolveOfficialNetwork, txIdFromReceipt, type OfficialAddressesFile } from "@bloxchain/sdk";
import { BaseError, ContractFunctionRevertedError, decodeFunctionData, getAddress, isAddress, isHash, parseAbi, type Address, type Hash } from "viem";
import { labChain, labClient } from "./sponsor-chain";

export const particleNetwork = resolveOfficialNetwork(official as OfficialAddressesFile, labChain.id);
export const particleMint = getOfficialBasicMint(particleNetwork);
export const payoutAbi = parseAbi([
  "function executeWithTimeLock(address target,uint256 value,bytes4 functionSelector,bytes params,uint256 gasLimit,bytes32 operationType) returns (uint256)",
  "error NoPermission(address caller)",
]);

export async function verifyParticle() {
  const rawAccount = process.env.BLOXCHAIN_DEMO_ACCOUNT;
  const account = rawAccount && isAddress(rawAccount) ? getAddress(rawAccount) : null;
  const factoryCode = await labClient.getCode({ address: particleMint.factory });
  const base = { factory: particleMint.factory, factoryLive: Boolean(factoryCode && factoryCode !== "0x"), account };
  if (!account) {
    return { ...base, status: "setup-required" as const, allowed: null, rejected: null };
  }
  const code = await labClient.getCode({ address: account });
  const expected = `0x363d3d373d3d3d363d73${particleMint.implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
  if (code?.toLowerCase() !== expected) {
    return { ...base, status: "unverified-account" as const, allowed: null, rejected: null };
  }
  async function receipt(target: Address, raw: string | undefined, status: "success" | "reverted") {
    if (!raw || !isHash(raw)) return null;
    try {
      const hash: Hash = raw;
      const [tx, receipt] = await Promise.all([
        labClient.getTransaction({ hash }), labClient.getTransactionReceipt({ hash }),
      ]);
      if (tx.to?.toLowerCase() !== target.toLowerCase() || receipt.status !== status) return null;
      const { args } = decodeFunctionData({ abi: payoutAbi, data: tx.input });
      if (status === "reverted") {
        try {
          await labClient.simulateContract({
            address: target, abi: payoutAbi, functionName: "executeWithTimeLock",
            args, account: tx.from, blockNumber: receipt.blockNumber - BigInt(1),
          });
          return null;
        } catch (error) {
          const revert = error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError);
          if (!(revert instanceof ContractFunctionRevertedError) || revert.data?.errorName !== "NoPermission") return null;
        }
      }
      return { hash, input: tx.input, from: tx.from, ledgerId: txIdFromReceipt(receipt, { address: target })?.toString() };
    } catch {
      return null;
    }
  }
  const [allowed, rejected] = await Promise.all([
    receipt(account, process.env.BLOXCHAIN_ALLOWED_TX, "success"),
    receipt(account, process.env.BLOXCHAIN_REJECTED_TX, "reverted"),
  ]);
  // Same calldata addresses the same requested operation. Two different senders
  // and an actual Bloxchain ledger event distinguish this from an unrelated revert.
  const sameOperation = Boolean(allowed?.ledgerId && rejected && allowed.from !== rejected.from && allowed.input === rejected.input);
  return {
    ...base,
    status: sameOperation ? "receipts-verified" as const : "evidence-required" as const,
    allowed: sameOperation ? { hash: allowed!.hash, ledgerId: allowed!.ledgerId } : null,
    rejected: sameOperation ? { hash: rejected!.hash } : null,
  };
}
