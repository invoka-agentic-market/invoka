/**
 * Bloxchain (ParticleCS) evidence for /transparency, read from Base Sepolia.
 *
 * The lab's budget sits in a BasicAccount minted by the official BasicFactory. The buyer agent's role
 * may only request a native-ETH top-up (executeWithTimeLock); the owner approves. This file checks:
 * - the account is an EIP-1167 clone of the official BasicAccount and the official factory says it minted it;
 * - BLOXCHAIN_ALLOWED_TX succeeded and opened a request in the account's ledger, which is read back;
 * - BLOXCHAIN_REJECTED_TX sent the identical calldata from another wallet, reverted, and replays as
 *   NoPermission at the block before it;
 * - optionally BLOXCHAIN_SELF_APPROVAL_TX: the requesting agent tried to approve its own request and was
 *   refused with NoPermission;
 * - optionally BLOXCHAIN_APPROVAL_TX: the owner approved that request (directly, or by a signature the
 *   broadcaster relayed) and the account's own TransactionEvent in the receipt says it COMPLETED.
 * It also reads the agent role's policy and any open requests straight from the account.
 * Scripts: scripts/particle-demo.mjs (operator steps) and scripts/particle-verify.mjs (runs this check).
 */
import official from "@bloxchain/contracts/official-deployed-addresses.json";
import {
  getOfficialBasicMint, readInnerOutcomes, resolveOfficialNetwork, txIdFromReceipt, txStatusName, TxAction,
  type OfficialAddressesFile,
} from "@bloxchain/sdk";
import {
  BaseError, ContractFunctionRevertedError, decodeFunctionData, getAddress, isAddress, isHash, keccak256, parseAbi,
  parseEther, stringToHex, type Address, type Hash, type TransactionReceipt,
} from "viem";
import { labChain, labClient } from "@/lib/sponsor-chain";

export const particleNetwork = resolveOfficialNetwork(official as OfficialAddressesFile, labChain.id);
export const particleMint = getOfficialBasicMint(particleNetwork);
export const NATIVE_TRANSFER_SELECTOR = "0xd8cb519d"; // bytes4(keccak256("__bloxchain_native_transfer__()"))
export const EXECUTE_WITH_TIMELOCK_SELECTOR = "0xe85b3c5e";
export const AGENT_ROLE_NAME = "INVOKA_BUYER_AGENT";
export const AGENT_ROLE = keccak256(stringToHex(AGENT_ROLE_NAME));
const TX_RECORD = [
  "struct TxParams { address requester; address target; uint256 value; uint256 gasLimit; bytes32 operationType; bytes4 executionSelector; bytes executionParams; }",
  "struct PaymentDetails { address recipient; uint256 nativeTokenAmount; address erc20TokenAddress; uint256 erc20TokenAmount; }",
  "struct TxRecord { uint256 txId; uint256 releaseTime; uint8 status; TxParams params; bytes32 message; bytes32 resultHash; PaymentDetails payment; }",
] as const;
export const payoutAbi = parseAbi([
  ...TX_RECORD,
  "struct MetaTxParams { uint256 chainId; uint256 nonce; address handlerContract; bytes4 handlerSelector; uint8 action; uint256 deadline; uint256 maxGasPrice; address signer; }",
  "struct MetaTransaction { TxRecord txRecord; MetaTxParams params; bytes32 message; bytes signature; bytes data; }",
  "function executeWithTimeLock(address target,uint256 value,bytes4 functionSelector,bytes params,uint256 gasLimit,bytes32 operationType) returns (uint256)",
  "function approveTimeLockExecution(uint256 txId) returns (uint256)",
  "function approveTimeLockExecutionWithMetaTx(MetaTransaction metaTx) returns (uint256)",
  "error NoPermission(address caller)",
]);
export const accountAbi = parseAbi([
  ...TX_RECORD,
  "struct FunctionPermission { bytes4 functionSelector; uint16 grantedActionsBitmap; bytes4[] handlerForSelectors; }",
  "function owner() view returns (address)",
  "function getTimeLockPeriodSec() view returns (uint256)",
  "function getTransaction(uint256 txId) view returns (TxRecord)",
  "function getPendingTransactions() view returns (uint256[])",
  "function getAuthorizedWallets(bytes32 roleHash) view returns (address[])",
  "function getActiveRolePermissions(bytes32 roleHash) view returns (FunctionPermission[])",
]);
const factoryAbi = parseAbi(["function isClone(address account) view returns (bool)"]);

/** One top-up: 0.0003 ETH, the amount the operator demo requests and the most the Approvals page approves. */
export const TOPUP_WEI = parseEther("0.0003");
const DEFAULT_TOPUP_BELOW = "0.0006"; // two 0.50 USDC funding swaps

/**
 * The agent's in-app top-up requests (particle-topup.ts). AGENT_TOPUP=bloxchain turns them on, with
 * BLOXCHAIN_DEMO_ACCOUNT as the lab's account; AGENT_TOPUP_BELOW_ETH sets the threshold (default 0.0006).
 */
export function topUpConfig() {
  const raw = process.env.BLOXCHAIN_DEMO_ACCOUNT;
  const below = (process.env.AGENT_TOPUP_BELOW_ETH || "").trim();
  const account = raw && isAddress(raw) ? getAddress(raw) : null;
  return {
    enabled: (process.env.AGENT_TOPUP || "").trim().toLowerCase() === "bloxchain" && Boolean(account),
    account,
    belowWei: parseEther(/^\d{1,6}(\.\d{1,18})?$/.test(below) ? below : DEFAULT_TOPUP_BELOW),
    valueWei: TOPUP_WEI,
  };
}

type Receipt = { hash: Hash; input: `0x${string}`; from: Address; blockNumber: bigint; ledgerId?: bigint; receipt: TransactionReceipt };

/** Fetches a transaction sent to `target` with the expected receipt status, or null. */
async function fetchTx(target: Address, raw: string | undefined, status: "success" | "reverted"): Promise<Receipt | null> {
  if (!raw || !isHash(raw)) return null;
  try {
    const [tx, receipt] = await Promise.all([labClient.getTransaction({ hash: raw }), labClient.getTransactionReceipt({ hash: raw })]);
    if (tx.to?.toLowerCase() !== target.toLowerCase() || receipt.status !== status) return null;
    return { hash: raw, input: tx.input, from: getAddress(tx.from), blockNumber: receipt.blockNumber, ledgerId: txIdFromReceipt(receipt, { address: target }), receipt };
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
    } else if (call.functionName === "approveTimeLockExecution") {
      await labClient.simulateContract({ ...replay, functionName: call.functionName, args: call.args });
    } else {
      return false;
    }
    return false;
  } catch (error) {
    const revert = error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError);
    return revert instanceof ContractFunctionRevertedError && revert.data?.errorName === "NoPermission"
      && getAddress(String(revert.data.args?.[0])) === getAddress(tx.from);
  }
}

const SELECTOR_NAMES: Record<string, string> = {
  [EXECUTE_WITH_TIMELOCK_SELECTOR]: "executeWithTimeLock",
  [NATIVE_TRANSFER_SELECTOR]: "native ETH transfer",
};
const ACTION_NAMES = Object.entries(TxAction).filter(([, bit]) => typeof bit === "number") as [string, number][];

/** The agent role's policy as the account stores it: its wallets and, per function, the actions it may take. */
async function readAgentPolicy(account: Address, owner: Address) {
  try {
    const [wallets, permissions] = await Promise.all([
      labClient.readContract({ address: account, abi: accountAbi, functionName: "getAuthorizedWallets", args: [AGENT_ROLE], account: owner }),
      labClient.readContract({ address: account, abi: accountAbi, functionName: "getActiveRolePermissions", args: [AGENT_ROLE], account: owner }),
    ]);
    return {
      role: AGENT_ROLE_NAME,
      wallets: wallets.map((wallet) => getAddress(wallet)),
      grants: permissions.map((p) => ({
        selector: p.functionSelector,
        function: SELECTOR_NAMES[p.functionSelector.toLowerCase()] ?? p.functionSelector,
        actions: ACTION_NAMES.filter(([, bit]) => (p.grantedActionsBitmap >> bit) & 1).map(([name]) => name),
      })),
    };
  } catch {
    return null;
  }
}

/** Ledger entries still waiting for the owner (newest five), as the account records them. */
async function readOpenRequests(account: Address, owner: Address) {
  try {
    const ids = await labClient.readContract({ address: account, abi: accountAbi, functionName: "getPendingTransactions", account: owner });
    const records = await Promise.all(ids.slice(-5).map((id) =>
      labClient.readContract({ address: account, abi: accountAbi, functionName: "getTransaction", args: [id], account: owner })));
    return records.map((r) => ({
      ledgerId: r.txId.toString(), status: txStatusName(r.status), requester: getAddress(r.params.requester),
      payee: getAddress(r.params.target), valueWei: r.params.value.toString(), releaseTime: Number(r.releaseTime),
      nativeTransfer: r.params.executionSelector.toLowerCase() === NATIVE_TRANSFER_SELECTOR,
    }));
  } catch {
    return null;
  }
}

/**
 * The owner's approval of `ledgerId`: a successful tx to the account that is either the owner's direct
 * approveTimeLockExecution, or approveTimeLockExecutionWithMetaTx carrying the owner's signature (checked
 * on chain by the account), and whose receipt holds the account's TransactionEvent for that id as COMPLETED.
 */
function approvalOf(account: Address, tx: Receipt | null, ledgerId: bigint, requester: Address, owner: Address) {
  if (!tx) return null;
  try {
    const call = decodeFunctionData({ abi: payoutAbi, data: tx.input });
    let method: "direct" | "signed" | null = null;
    if (call.functionName === "approveTimeLockExecution" && call.args[0] === ledgerId && tx.from === getAddress(owner)) method = "direct";
    if (call.functionName === "approveTimeLockExecutionWithMetaTx") {
      const meta = call.args[0];
      if (meta.txRecord.txId === ledgerId && getAddress(meta.params.signer) === getAddress(owner)) method = "signed";
    }
    if (!method) return null;
    const outcome = readInnerOutcomes(tx.receipt, { address: account }).find((o) => o.txId === ledgerId);
    if (!outcome || outcome.statusName !== "COMPLETED" || getAddress(outcome.requester) !== requester) return null;
    return { hash: tx.hash, method, signer: getAddress(owner), relayer: tx.from, block: tx.blockNumber.toString(), status: outcome.statusName };
  } catch {
    return null;
  }
}

export async function verifyParticle() {
  const rawAccount = process.env.BLOXCHAIN_DEMO_ACCOUNT;
  const account = rawAccount && isAddress(rawAccount) ? getAddress(rawAccount) : null;
  const factoryCode = await labClient.getCode({ address: particleMint.factory });
  const topUp = topUpConfig();
  const base = {
    factory: particleMint.factory, factoryLive: Boolean(factoryCode && factoryCode !== "0x"), account,
    /** Whether the running app's agent files top-up requests on this account when it is low on ETH. */
    agentTopUp: { enabled: topUp.enabled, belowWei: topUp.belowWei.toString(), valueWei: topUp.valueWei.toString() },
  };
  const empty = { governance: null, policy: null, openRequests: null, allowed: null, rejected: null, selfApproval: null, approval: null, request: null };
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

  // Bloxchain ledger and role reads are role-gated; read them as the owner.
  const [allowed, rejected, selfTx, approvalTx, policy, openRequests] = await Promise.all([
    fetchTx(account, process.env.BLOXCHAIN_ALLOWED_TX, "success"),
    fetchTx(account, process.env.BLOXCHAIN_REJECTED_TX, "reverted"),
    fetchTx(account, process.env.BLOXCHAIN_SELF_APPROVAL_TX, "reverted"),
    fetchTx(account, process.env.BLOXCHAIN_APPROVAL_TX, "success"),
    readAgentPolicy(account, owner),
    readOpenRequests(account, owner),
  ]);
  // Same calldata from two senders: the agent's request opened a ledger entry, the other wallet's reverted
  // with NoPermission (replayed at the prior block). That separates a refusal from an unrelated revert.
  const sameOperation = Boolean(
    allowed?.ledgerId !== undefined && rejected && allowed.from !== rejected.from && allowed.input === rejected.input
    && decodeFunctionData({ abi: payoutAbi, data: allowed.input }).functionName === "executeWithTimeLock"
    && (await refusedWithNoPermission(account, rejected)),
  );
  if (!sameOperation || !allowed || !rejected) return { ...base, ...empty, governance, policy, openRequests, status: "evidence-required" as const };
  const ledgerId = allowed.ledgerId!;

  // The request as the account's ledger records it now.
  let request = null;
  try {
    const record = await labClient.readContract({ address: account, abi: accountAbi, functionName: "getTransaction", args: [ledgerId], account: owner });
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
      if (call.functionName === "approveTimeLockExecution" && call.args[0] === ledgerId && (await refusedWithNoPermission(account, selfTx))) {
        selfApproval = { hash: selfTx.hash };
      }
    } catch {
      selfApproval = null;
    }
  }

  // Optional: the owner approved the request and the account executed the payout.
  const approval = approvalOf(account, approvalTx, ledgerId, allowed.from, owner);

  return {
    ...base, governance, policy, openRequests, request, selfApproval, approval, status: "receipts-verified" as const,
    allowed: { hash: allowed.hash, ledgerId: ledgerId.toString(), from: allowed.from },
    rejected: { hash: rejected.hash, from: rejected.from },
  };
}
