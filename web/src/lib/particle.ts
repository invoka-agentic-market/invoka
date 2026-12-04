/**
 * Bloxchain (ParticleCS) evidence for /sponsors, read from Base Sepolia.
 *
 * The lab's budget sits in a BasicAccount minted by the official BasicFactory. The buyer agent's role
 * may only request a native-ETH top-up (executeWithTimeLock); the owner approves. This file checks:
 * - the account is an EIP-1167 clone of the official BasicAccount and the official factory says it minted it;
 * - BLOXCHAIN_ALLOWED_TX succeeded and opened a request in the account's ledger, which is read back;
 * - BLOXCHAIN_REJECTED_TX sent the identical calldata from another wallet, reverted, and replays as
 *   NoPermission at the block before it;
 * - optionally BLOXCHAIN_SELF_APPROVAL_TX: the requesting agent tried to approve its own request and was
 *   refused with NoPermission.
 * Scripts: scripts/particle-demo.mjs (operator steps) and scripts/particle-verify.mjs (runs this check).
 */
import official from "@bloxchain/contracts/official-deployed-addresses.json";
import { getOfficialBasicMint, resolveOfficialNetwork, txIdFromReceipt, txStatusName, type OfficialAddressesFile } from "@bloxchain/sdk";
import {
  BaseError, ContractFunctionRevertedError, decodeFunctionData, getAddress, isAddress, isHash, parseAbi, type Address, type Hash,
} from "viem";
import { labChain, labClient } from "@/lib/sponsor-chain";

export const particleNetwork = resolveOfficialNetwork(official as OfficialAddressesFile, labChain.id);
export const particleMint = getOfficialBasicMint(particleNetwork);
export const NATIVE_TRANSFER_SELECTOR = "0xd8cb519d"; // bytes4(keccak256("__bloxchain_native_transfer__()"))
export const payoutAbi = parseAbi([
  "function executeWithTimeLock(address target,uint256 value,bytes4 functionSelector,bytes params,uint256 gasLimit,bytes32 operationType) returns (uint256)",
  "function approveTimeLockExecution(uint256 txId) returns (uint256)",
  "error NoPermission(address caller)",
]);
const accountAbi = parseAbi([
  "struct TxParams { address requester; address target; uint256 value; uint256 gasLimit; bytes32 operationType; bytes4 executionSelector; bytes executionParams; }",
  "struct PaymentDetails { address recipient; uint256 nativeTokenAmount; address erc20TokenAddress; uint256 erc20TokenAmount; }",
  "struct TxRecord { uint256 txId; uint256 releaseTime; uint8 status; TxParams params; bytes32 message; bytes32 resultHash; PaymentDetails payment; }",
  "function owner() view returns (address)",
  "function getTimeLockPeriodSec() view returns (uint256)",
  "function getTransaction(uint256 txId) view returns (TxRecord)",
]);
const factoryAbi = parseAbi(["function isClone(address account) view returns (bool)"]);

type Receipt = { hash: Hash; input: `0x${string}`; from: Address; blockNumber: bigint; ledgerId?: bigint };

/** Fetches a transaction sent to `target` with the expected receipt status, or null. */
async function fetchTx(target: Address, raw: string | undefined, status: "success" | "reverted"): Promise<Receipt | null> {
  if (!raw || !isHash(raw)) return null;
  try {
    const [tx, receipt] = await Promise.all([labClient.getTransaction({ hash: raw }), labClient.getTransactionReceipt({ hash: raw })]);
    if (tx.to?.toLowerCase() !== target.toLowerCase() || receipt.status !== status) return null;
    return { hash: raw, input: tx.input, from: getAddress(tx.from), blockNumber: receipt.blockNumber, ledgerId: txIdFromReceipt(receipt, { address: target }) };
  } catch {
    return null;
  }
}

/** Replays a reverted call as an eth_call at the block before it; true when the account answers NoPermission(sender). */
async function refusedWithNoPermission(target: Address, tx: Receipt) {
  try {
    const call = decodeFunctionData({ abi: payoutAbi, data: tx.input });
    const replay = { address: target, abi: payoutAbi, account: tx.from, blockNumber: tx.blockNumber - BigInt(1) } as const;
    if (call.functionName === "executeWithTimeLock") {
      await labClient.simulateContract({ ...replay, functionName: call.functionName, args: call.args });
    } else {
      await labClient.simulateContract({ ...replay, functionName: call.functionName, args: call.args });
    }
    return false;
  } catch (error) {
    const revert = error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError);
    return revert instanceof ContractFunctionRevertedError && revert.data?.errorName === "NoPermission"
      && getAddress(String(revert.data.args?.[0])) === getAddress(tx.from);
  }
}

export async function verifyParticle() {
  const rawAccount = process.env.BLOXCHAIN_DEMO_ACCOUNT;
  const account = rawAccount && isAddress(rawAccount) ? getAddress(rawAccount) : null;
  const factoryCode = await labClient.getCode({ address: particleMint.factory });
  const base = { factory: particleMint.factory, factoryLive: Boolean(factoryCode && factoryCode !== "0x"), account };
  const empty = { governance: null, allowed: null, rejected: null, selfApproval: null, request: null };
  if (!account) return { ...base, ...empty, status: "setup-required" as const };
  const expected = `0x363d3d373d3d3d363d73${particleMint.implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
  const [code, minted] = await Promise.all([
    labClient.getCode({ address: account }),
    labClient.readContract({ address: particleMint.factory, abi: factoryAbi, functionName: "isClone", args: [account] }).catch(() => false),
  ]);
  if (code?.toLowerCase() !== expected || !minted) return { ...base, ...empty, status: "unverified-account" as const };
  const [owner, timeLockSec] = await Promise.all([
    labClient.readContract({ address: account, abi: accountAbi, functionName: "owner" }),
    labClient.readContract({ address: account, abi: accountAbi, functionName: "getTimeLockPeriodSec" }),
  ]);
  const governance = { owner, timeLockSec: Number(timeLockSec) };

  const [allowed, rejected, selfTx] = await Promise.all([
    fetchTx(account, process.env.BLOXCHAIN_ALLOWED_TX, "success"),
    fetchTx(account, process.env.BLOXCHAIN_REJECTED_TX, "reverted"),
    fetchTx(account, process.env.BLOXCHAIN_SELF_APPROVAL_TX, "reverted"),
  ]);
  // Same calldata from two senders: the agent's request opened a ledger entry, the other wallet's reverted
  // with NoPermission (replayed at the prior block). That separates a refusal from an unrelated revert.
  const sameOperation = Boolean(
    allowed?.ledgerId !== undefined && rejected && allowed.from !== rejected.from && allowed.input === rejected.input
    && decodeFunctionData({ abi: payoutAbi, data: allowed.input }).functionName === "executeWithTimeLock"
    && (await refusedWithNoPermission(account, rejected)),
  );
  if (!sameOperation || !allowed || !rejected) return { ...base, ...empty, governance, status: "evidence-required" as const };

  // The request as the account's ledger records it now (Bloxchain reads are role-gated; read as the owner).
  let request = null;
  try {
    const record = await labClient.readContract({ address: account, abi: accountAbi, functionName: "getTransaction", args: [allowed.ledgerId!], account: owner });
    if (getAddress(record.params.requester) === getAddress(allowed.from)) {
      request = {
        ledgerId: record.txId.toString(), status: txStatusName(record.status), releaseTime: Number(record.releaseTime),
        valueWei: record.params.value.toString(), payee: record.params.target,
        nativeTransfer: record.params.executionSelector.toLowerCase() === NATIVE_TRANSFER_SELECTOR,
      };
    }
  } catch {
    request = null;
  }

  // Optional: the requesting agent tried to approve its own request and was refused.
  let selfApproval = null;
  if (selfTx && selfTx.from === allowed.from) {
    try {
      const call = decodeFunctionData({ abi: payoutAbi, data: selfTx.input });
      if (call.functionName === "approveTimeLockExecution" && call.args[0] === allowed.ledgerId && (await refusedWithNoPermission(account, selfTx))) {
        selfApproval = { hash: selfTx.hash };
      }
    } catch {
      selfApproval = null;
    }
  }

  return {
    ...base, governance, request, selfApproval, status: "receipts-verified" as const,
    allowed: { hash: allowed.hash, ledgerId: allowed.ledgerId!.toString(), from: allowed.from },
    rejected: { hash: rejected.hash, from: rejected.from },
  };
}
