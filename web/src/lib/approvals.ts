/**
 * Approvals: the lab owner reviews the buyer agent's top-up requests on the governed account
 * (Bloxchain BasicAccount, BLOXCHAIN_DEMO_ACCOUNT, Base Sepolia) and approves or cancels them by signature.
 *
 * The browser signs the Bloxchain meta-transaction (EIP-712) with the owner's wallet; this server relays
 * it with the broadcaster key (BLOXCHAIN_BROADCASTER_KEY, server-only). The account itself checks the
 * owner's signature and the broadcaster's role. Before relaying, this server also checks:
 * - the signed-in wallet (SIWE session) is the account's owner, read on chain;
 * - the request is PENDING and a native-ETH transfer;
 * - for an approval: the payee is the wallet that asked, that wallet holds the buyer-agent role, and the
 *   amount is at most 0.0003 ETH (Bloxchain 1.1.0 cannot whitelist native payees, so this guard lives here);
 * - the signature recovers to the owner for exactly the meta-transaction the account generates.
 * Then it simulates, sends, waits for the receipt and returns the tx link.
 */
import {
  ALL_ERROR_ABI, GUARD_CONTROLLER_FUNCTION_SELECTORS as GC, TxAction, buildMetaTxTypedData, readInnerOutcomes, txStatusName,
} from "@bloxchain/sdk";
import {
  BaseError, RawContractError, createWalletClient, decodeErrorResult, encodeFunctionData, formatEther, getAddress, hashTypedData,
  http, isAddress, isHex, parseAbi, parseGwei, recoverAddress, type Address, type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { AGENT_ROLE, NATIVE_TRANSFER_SELECTOR, TOPUP_WEI } from "@/lib/particle";
import { labChain, labClient } from "@/lib/sponsor-chain";

export const explorer = "https://sepolia.basescan.org";
/** A signed decision expires after 15 minutes. */
const META_TTL_SEC = BigInt(900);
/** The broadcaster never pays more than this per gas for a relay (Base Sepolia runs near 0.01 gwei). */
const MAX_GAS_PRICE = parseGwei("1");
const RECEIPT_TIMEOUT_MS = 50_000;
const HISTORY_SCAN = BigInt(1000);

const STRUCTS = [
  "struct TxParams { address requester; address target; uint256 value; uint256 gasLimit; bytes32 operationType; bytes4 executionSelector; bytes executionParams; }",
  "struct PaymentDetails { address recipient; uint256 nativeTokenAmount; address erc20TokenAddress; uint256 erc20TokenAmount; }",
  "struct TxRecord { uint256 txId; uint256 releaseTime; uint8 status; TxParams params; bytes32 message; bytes32 resultHash; PaymentDetails payment; }",
  "struct MetaTxParams { uint256 chainId; uint256 nonce; address handlerContract; bytes4 handlerSelector; uint8 action; uint256 deadline; uint256 maxGasPrice; address signer; }",
  "struct MetaTransaction { TxRecord txRecord; MetaTxParams params; bytes32 message; bytes signature; bytes data; }",
] as const;
const ledgerAbi = parseAbi([
  ...STRUCTS,
  "function owner() view returns (address)",
  "function protocolVersion() pure returns (string)",
  "function getBroadcasters() view returns (address[])",
  "function getTimeLockPeriodSec() view returns (uint256)",
  "function getAuthorizedWallets(bytes32 roleHash) view returns (address[])",
  "function getTransaction(uint256 txId) view returns (TxRecord)",
  "function getTransactionHistory(uint256 fromTxId, uint256 toTxId) view returns (TxRecord[])",
  "function createMetaTxParams(address handlerContract, bytes4 handlerSelector, uint8 action, uint256 deadline, uint256 maxGasPrice, address signer) view returns (MetaTxParams)",
  "function generateUnsignedMetaTransactionForExisting(uint256 txId, MetaTxParams metaTxParams) view returns (MetaTransaction)",
  "function approveTimeLockExecutionWithMetaTx(MetaTransaction metaTx) returns (uint256)",
  "function cancelTimeLockExecutionWithMetaTx(MetaTransaction metaTx) returns (uint256)",
  "error NoPermission(address caller)",
]);

export type Decision = "approve" | "cancel";
const DECISIONS = {
  approve: { selector: GC.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, action: TxAction.SIGN_META_APPROVE, done: "COMPLETED" },
  cancel: { selector: GC.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR, action: TxAction.SIGN_META_CANCEL, done: "CANCELLED" },
} as const;

/** A refusal with the HTTP status the route should answer. */
export class ApprovalError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type TxRecord = {
  txId: bigint; releaseTime: bigint; status: number;
  params: { requester: Address; target: Address; value: bigint; executionSelector: Hex };
};

export interface ApprovalRequest {
  id: string;
  status: string;
  requester: Address;
  /** The requester holds the buyer-agent role on the account. */
  requesterIsAgent: boolean;
  requesterName: string | null;
  payee: Address;
  valueWei: string;
  /** When it was filed (release time minus the timelock), in Unix seconds. */
  requestedAt: number;
  /** From then on the owner may also approve it directly, without a signature. */
  releaseTime: number;
  checks: { payeeIsRequester: boolean; withinLimit: boolean; agentRole: boolean };
  /** Whether this server will relay an approval (a cancel is always allowed while pending). */
  approvable: boolean;
}

// ---------- configuration ----------

function accountAddress(): Address | null {
  const raw = (process.env.BLOXCHAIN_DEMO_ACCOUNT || "").trim();
  return isAddress(raw) ? getAddress(raw) : null;
}

let broadcasterCache: { raw: string; account: PrivateKeyAccount | null } | null = null;
function broadcaster(): PrivateKeyAccount | null {
  const raw = (process.env.BLOXCHAIN_BROADCASTER_KEY || "").trim();
  if (broadcasterCache?.raw !== raw) {
    let account: PrivateKeyAccount | null = null;
    try {
      account = raw ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex) : null;
    } catch {
      account = null;
    }
    broadcasterCache = { raw, account };
  }
  return broadcasterCache.account;
}

// ---------- reads ----------

async function readAccount(account: Address) {
  const owner = getAddress(await labClient.readContract({ address: account, abi: ledgerAbi, functionName: "owner" }));
  const read = { address: account, abi: ledgerAbi, account: owner } as const;
  const [timeLockSec, broadcasters, agentWallets, budgetWei] = await Promise.all([
    labClient.readContract({ ...read, functionName: "getTimeLockPeriodSec" }),
    labClient.readContract({ ...read, functionName: "getBroadcasters" }).catch(() => [] as readonly Address[]),
    labClient.readContract({ ...read, functionName: "getAuthorizedWallets", args: [AGENT_ROLE] }).catch(() => [] as readonly Address[]),
    labClient.getBalance({ address: account }),
  ]);
  return {
    account, owner, timeLockSec, budgetWei,
    broadcasters: broadcasters.map((b) => getAddress(b)),
    agentWallets: new Set(agentWallets.map((w) => getAddress(w))),
  };
}
type AccountState = Awaited<ReturnType<typeof readAccount>>;

function describe(r: TxRecord, state: AccountState): ApprovalRequest {
  const requester = getAddress(r.params.requester);
  const payee = getAddress(r.params.target);
  const checks = {
    payeeIsRequester: payee === requester,
    withinLimit: r.params.value > BigInt(0) && r.params.value <= TOPUP_WEI,
    agentRole: state.agentWallets.has(requester),
  };
  return {
    id: r.txId.toString(), status: txStatusName(r.status), requester, requesterIsAgent: checks.agentRole, requesterName: null,
    payee, valueWei: r.params.value.toString(),
    requestedAt: Number(r.releaseTime - state.timeLockSec), releaseTime: Number(r.releaseTime),
    checks, approvable: checks.payeeIsRequester && checks.withinLimit && checks.agentRole,
  };
}

const isTopUp = (r: TxRecord) => r.txId > BigInt(0) && r.params.executionSelector.toLowerCase() === NATIVE_TRANSFER_SELECTOR;

async function readRequests(state: AccountState) {
  const history = await labClient.readContract({
    address: state.account, abi: ledgerAbi, functionName: "getTransactionHistory", args: [BigInt(1), HISTORY_SCAN], account: state.owner,
  }).catch(() => [] as readonly TxRecord[]);
  return (history as readonly TxRecord[]).filter(isTopUp).map((r) => describe(r, state)).reverse();
}

/** The requests on the governed account and what the viewer may do. Read live; never throws for RPC errors. */
export async function listApprovals(viewer: string | null, options: { summary?: boolean; names?: (a: Address) => Promise<string | null> } = {}) {
  const account = accountAddress();
  const relayer = broadcaster();
  const base = { configured: Boolean(account), account, explorer, limitWei: TOPUP_WEI.toString(), viewer: viewer ? getAddress(viewer) : null };
  if (!account) return { ...base, available: false as const };
  let state: AccountState;
  try {
    state = await readAccount(account);
  } catch {
    return { ...base, available: false as const };
  }
  const requests = await readRequests(state);
  const pending = requests.filter((r) => r.status === "PENDING");
  if (options.summary) return { ...base, available: true as const, pending: pending.map((r) => ({ id: r.id, valueWei: r.valueWei })) };
  const recent = requests.filter((r) => r.status !== "PENDING").slice(0, 8);
  if (options.names) {
    const unique = [...new Set([...pending, ...recent].map((r) => r.requester))];
    const names = new Map(await Promise.all(unique.map(async (a) => [a, await options.names!(a).catch(() => null)] as const)));
    for (const r of [...pending, ...recent]) r.requesterName = names.get(r.requester) ?? null;
  }
  return {
    ...base, available: true as const,
    owner: state.owner,
    viewerIsOwner: Boolean(viewer && getAddress(viewer) === state.owner),
    /** The server can relay signed decisions: it has a broadcaster key the account recognizes. */
    relayReady: Boolean(relayer && state.broadcasters.includes(relayer.address)),
    timeLockSec: Number(state.timeLockSec),
    budgetWei: state.budgetWei.toString(),
    pending,
    recent,
  };
}

// ---------- decisions ----------

async function checkDecision(session: string | null, txIdRaw: unknown, decision: unknown) {
  if (decision !== "approve" && decision !== "cancel") throw new ApprovalError("Choose approve or cancel.");
  if (typeof txIdRaw !== "string" && typeof txIdRaw !== "number") throw new ApprovalError("Missing request id.");
  if (!/^[0-9]{1,12}$/.test(String(txIdRaw))) throw new ApprovalError("Invalid request id.");
  const txId = BigInt(String(txIdRaw));
  if (!session) throw new ApprovalError("Sign in with the lab owner's wallet first.", 401);
  const account = accountAddress();
  const relayer = broadcaster();
  if (!account || !relayer) throw new ApprovalError("Approvals are not set up on this server.", 503);
  const state = await readAccount(account).catch(() => {
    throw new ApprovalError("Could not read the governed account right now. Try again.", 503);
  });
  if (getAddress(session) !== state.owner) throw new ApprovalError("Only the lab owner can approve or cancel requests.", 403);
  if (!state.broadcasters.includes(relayer.address)) throw new ApprovalError("This server's relayer is not the account's broadcaster.", 503);
  const record = await labClient.readContract({
    address: account, abi: ledgerAbi, functionName: "getTransaction", args: [txId], account: state.owner,
  }) as TxRecord;
  if (record.txId !== txId || !isTopUp(record)) throw new ApprovalError(`Request #${txId} is not a top-up request on this account.`, 404);
  const request = describe(record, state);
  if (request.status !== "PENDING") throw new ApprovalError(`Request #${txId} is ${request.status.toLowerCase()}, not pending.`, 409);
  if (decision === "approve") {
    if (!request.checks.agentRole) throw new ApprovalError(`Request #${txId} was not filed by a buyer agent. Cancel it instead.`);
    if (!request.checks.payeeIsRequester) throw new ApprovalError(`Request #${txId} pays someone other than the agent that asked. Cancel it instead.`);
    if (!request.checks.withinLimit) throw new ApprovalError(`Request #${txId} asks for more than ${formatEther(TOPUP_WEI)} ETH. Cancel it instead.`);
    if (state.budgetWei < record.params.value) throw new ApprovalError("The governed account holds less than this request. Fund it first.", 409);
  }
  return { txId, decision: decision as Decision, account, relayer, state, request };
}

/** The meta-transaction exactly as the account generates it, and its EIP-712 form (checked to give the same digest). */
async function unsignedFor(account: Address, owner: Address, txId: bigint, params: MetaTxParams) {
  const read = { address: account, abi: ledgerAbi, account: owner } as const;
  const [unsigned, version] = await Promise.all([
    labClient.readContract({ ...read, functionName: "generateUnsignedMetaTransactionForExisting", args: [txId, params] }),
    labClient.readContract({ ...read, functionName: "protocolVersion" }),
  ]);
  // The SDK types status and action as its enums; the values are the same numbers the account returns.
  const typedData = buildMetaTxTypedData(unsigned as unknown as Parameters<typeof buildMetaTxTypedData>[0], account, labChain.id, version);
  if (hashTypedData(typedData) !== unsigned.message) throw new ApprovalError("The approval data does not match the account's own digest.", 500);
  return { unsigned, typedData };
}

type MetaTxParams = {
  chainId: bigint; nonce: bigint; handlerContract: Address; handlerSelector: Hex; action: number;
  deadline: bigint; maxGasPrice: bigint; signer: Address;
};

/** BigInts as decimal strings, for JSON. */
function jsonSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

/** Step 1: the typed data the owner's wallet signs for this decision. */
export async function prepareDecision(session: string | null, body: { id?: unknown; decision?: unknown }) {
  const { txId, decision, account, state, request } = await checkDecision(session, body.id, body.decision);
  const d = DECISIONS[decision];
  const params = await labClient.readContract({
    address: account, abi: ledgerAbi, functionName: "createMetaTxParams", account: state.owner,
    args: [account, d.selector, d.action, META_TTL_SEC, MAX_GAS_PRICE, state.owner],
  });
  const { unsigned, typedData } = await unsignedFor(account, state.owner, txId, params);
  const { EIP712Domain: _domainType, ...types } = typedData.types;
  void _domainType;
  return {
    id: txId.toString(), decision, request,
    params: jsonSafe(unsigned.params),
    typedData: jsonSafe({ domain: typedData.domain, types, primaryType: typedData.primaryType, message: typedData.message }),
    digest: unsigned.message,
  };
}

function parseParams(raw: unknown): MetaTxParams {
  const p = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown) => {
    if ((typeof v !== "string" && typeof v !== "number") || !/^[0-9]{1,78}$/.test(String(v))) throw new ApprovalError("Invalid signed parameters.");
    return BigInt(String(v));
  };
  const addr = (v: unknown) => {
    if (typeof v !== "string" || !isAddress(v)) throw new ApprovalError("Invalid signed parameters.");
    return getAddress(v);
  };
  if (typeof p.handlerSelector !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(p.handlerSelector)) throw new ApprovalError("Invalid signed parameters.");
  return {
    chainId: int(p.chainId), nonce: int(p.nonce), handlerContract: addr(p.handlerContract), handlerSelector: p.handlerSelector.toLowerCase() as Hex,
    action: Number(int(p.action)), deadline: int(p.deadline), maxGasPrice: int(p.maxGasPrice), signer: addr(p.signer),
  };
}

// One relay at a time per server instance, so the broadcaster's nonces never collide.
let relaying: Promise<unknown> = Promise.resolve();

/**
 * Step 2: check the owner's signature and relay it with the broadcaster key. With dryRun, stop after the
 * simulation (nothing is sent).
 */
export async function relayDecision(
  session: string | null,
  body: { id?: unknown; decision?: unknown; params?: unknown; signature?: unknown; dryRun?: unknown },
) {
  const { txId, decision, account, relayer, state } = await checkDecision(session, body.id, body.decision);
  const d = DECISIONS[decision];
  if (typeof body.signature !== "string" || !isHex(body.signature) || body.signature.length < 132) throw new ApprovalError("Missing signature.");
  const signature = body.signature as Hex;
  const params = parseParams(body.params);
  const now = (await labClient.getBlock()).timestamp;
  if (params.chainId !== BigInt(labChain.id) || params.handlerContract !== account || params.handlerSelector !== d.selector.toLowerCase()
    || params.action !== d.action || params.signer !== state.owner || params.maxGasPrice > MAX_GAS_PRICE) {
    throw new ApprovalError("The signed parameters are not this account's " + decision + " of the request.");
  }
  if (params.deadline <= now) throw new ApprovalError("The signature expired. Sign again.", 409);
  if (params.deadline > now + META_TTL_SEC + BigInt(300)) throw new ApprovalError("The signature's deadline is too far ahead.");

  const { unsigned } = await unsignedFor(account, state.owner, txId, params);
  let signer: Address;
  try {
    signer = getAddress(await recoverAddress({ hash: unsigned.message, signature }));
  } catch {
    throw new ApprovalError("The signature could not be read.");
  }
  if (signer !== state.owner) throw new ApprovalError("This signature is not from the lab owner. Nothing was sent.", 403);
  const signed = { ...unsigned, signature };
  const data = decision === "approve"
    ? encodeFunctionData({ abi: ledgerAbi, functionName: "approveTimeLockExecutionWithMetaTx", args: [signed] })
    : encodeFunctionData({ abi: ledgerAbi, functionName: "cancelTimeLockExecutionWithMetaTx", args: [signed] });

  try {
    await labClient.call({ account: relayer, to: account, data });
  } catch (error) {
    throw new ApprovalError(`The account would refuse this ${decision} (${revertReason(error)}). Nothing was sent.`, 409);
  }
  if (body.dryRun === true) return { id: txId.toString(), decision, simulated: true as const };

  const run = relaying.then(() => send(data, relayer, account, txId, d.done, decision, state.owner));
  relaying = run.catch(() => undefined);
  return run;
}

async function send(data: Hex, relayer: PrivateKeyAccount, account: Address, txId: bigint, expected: string, decision: Decision, owner: Address) {
  const gas = ((await labClient.estimateGas({ account: relayer, to: account, data })) * BigInt(13)) / BigInt(10);
  const fees = await labClient.estimateFeesPerGas();
  const maxFeePerGas = fees.maxFeePerGas > MAX_GAS_PRICE ? MAX_GAS_PRICE : fees.maxFeePerGas;
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : fees.maxPriorityFeePerGas;
  const wallet = createWalletClient({
    account: relayer, chain: labChain, transport: http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 15_000 }),
  });
  const hash = await wallet.sendTransaction({ to: account, data, gas, maxFeePerGas, maxPriorityFeePerGas });
  const link = `${explorer}/tx/${hash}`;
  const receipt = await labClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS }).catch(() => null);
  if (!receipt) return { id: txId.toString(), decision, hash, link, status: "SENT", confirmed: false as const };
  if (receipt.status !== "success") throw new ApprovalError(`The relay reverted on chain: ${link}`, 502);
  const outcome = readInnerOutcomes(receipt, { address: account }).find((o) => o.txId === txId);
  const record = await labClient.readContract({
    address: account, abi: ledgerAbi, functionName: "getTransaction", args: [txId], account: owner,
  }).catch(() => null);
  const status = record ? txStatusName(record.status) : outcome?.statusName ?? "UNKNOWN";
  return {
    id: txId.toString(), decision, hash, link, block: receipt.blockNumber.toString(), status,
    confirmed: true as const, ok: status === expected,
  };
}

/** The account's custom error name from a failed eth_call, e.g. NoPermission. */
function revertReason(error: unknown): string {
  if (!(error instanceof BaseError)) return "unknown error";
  const raw = error.walk((cause) => cause instanceof RawContractError) as RawContractError | null;
  const data = typeof raw?.data === "string" ? raw.data : raw?.data?.data;
  if (data && data !== "0x") {
    try {
      return decodeErrorResult({ abi: [...ledgerAbi, ...ALL_ERROR_ABI], data }).errorName;
    } catch {
      return data.slice(0, 10);
    }
  }
  return error.shortMessage;
}
