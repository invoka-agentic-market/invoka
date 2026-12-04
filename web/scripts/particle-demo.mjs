// Bloxchain (ParticleCS) governed account for Invoka on Base Sepolia.
//
// The lab's budget sits in a BasicAccount minted by the official BasicFactory. The buyer agent
// (concierge.labagents.eth) holds one custom role that can only REQUEST a native-ETH transfer:
// executeWithTimeLock + __bloxchain_native_transfer__. Nothing moves until the owner approves, alone
// after the account's timelock, or at once by signing an approval that the broadcaster relays.
// A wallet without a role that sends the identical request is reverted on chain with NoPermission.
//
//   cd web
//   node --env-file=.env --env-file=../ens/.env --env-file=.env.bloxchain scripts/particle-demo.mjs STEP [--send]
//
// Steps, in order:
//   wallets --file PATH  create broadcaster, recovery and outsider test keys in PATH (mode 600); prints addresses
//   status               balances, account, roles and the agent's request (read-only)
//   bridge [--eth 0.01]  owner: Sepolia -> Base Sepolia deposit through Base's official L1StandardBridge
//   mint                 owner: BasicFactory.cloneBlox(owner, broadcaster, recovery, 1 day)
//   fund                 owner: gas for the agent, outsider and broadcaster, and the account's budget
//   roles                owner signs, broadcaster submits one role batch (agent role and payout grants)
//   request              agent: executeWithTimeLock(top-up to itself)   -> allowed, pending review
//   reject               outsider: the identical call                   -> reverts NoPermission
//   self-approve         agent: approveTimeLockExecution(its request)   -> reverts NoPermission
//   approve [--meta]     owner approves after the timelock; --meta: owner signs now, broadcaster relays
//           [--id N]     approve another pending request (default: the evidence request); the payee must be the agent
//   request --force      a further agent request (logged under "requests"), e.g. to approve live in a demo
//
// A step only simulates (eth_call) and prints what it would do unless --send is given. Keys come from
// the environment and are never printed: PRIVATE_KEY (owner, ens/.env), AGENT_PRIVATE_KEY (web/.env),
// BLOXCHAIN_BROADCASTER_KEY, BLOXCHAIN_RECOVERY_KEY and BLOXCHAIN_OUTSIDER_KEY (web/.env.bloxchain).
// Every sent transaction is appended to deployments/bloxchain-base-sepolia.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  ABIS, ALL_ERROR_ABI, CORE_ROLE_HASHES, GUARD_CONTROLLER_FUNCTION_SELECTORS as GC, GUARD_CONTROLLER_OPERATION_TYPES,
  GuardController, RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC, RUNTIME_RBAC_OPERATION_TYPES, RoleConfigActionType, TxAction,
  TxStatus, basicFactorySendGasLimit, buildMetaTxTypedData, createBitmapFromActions, encodeAddFunctionToRole, toContractValue,
  encodeAddWallet, encodeCreateRole, getOfficialBasicMint, readInnerOutcomes, resolveHandlerForSelectors,
  resolveOfficialNetwork, roleConfigBatchExecutionParams, txIdFromReceipt,
} from "@bloxchain/sdk";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, formatEther,
  getAddress, hashTypedData, http, keccak256, parseAbi, parseEther, parseEventLogs, parseGwei, stringToHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia, sepolia } from "viem/chains";

const args = process.argv.slice(2);
const step = args[0];
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const SEND = args.includes("--send");

// ---------- fixed demo parameters ----------
const EXPECTED = {
  owner: "0x3bcb88c92F45035b401F592534f766E7aEdD3535", // lab manager, owns labagents.eth
  agent: "0xa888841a5eF670Fe103BD050a6386800daAA8A94", // concierge.labagents.eth (buyer agent)
};
const TIMELOCK_SEC = 86_400n; // BasicAccount.MIN_TIME_LOCK_PERIOD (1 day); shorter reverts InvalidTimeLockPeriod
const TOPUP_WEI = parseEther("0.0003"); // one run's funding cap (MAX_FUNDING_WEI in src/lib/sponsor-chain.ts)
const INNER_GAS_LIMIT = 100_000n; // gas forwarded to the payee by the approved native transfer
const AGENT_ROLE_NAME = "INVOKA_BUYER_AGENT";
const AGENT_ROLE = keccak256(stringToHex(AGENT_ROLE_NAME));
const { OWNER_ROLE, BROADCASTER_ROLE } = CORE_ROLE_HASHES;
const NATIVE = GC.NATIVE_TRANSFER_SELECTOR; // bytes4(keccak256("__bloxchain_native_transfer__()"))
const META_TTL_SEC = 3_600n; // signed meta-transactions expire after an hour
const META_MAX_GAS_PRICE = parseGwei("1"); // Base Sepolia runs near 0.006 gwei
const FUND = { agent: parseEther("0.002"), outsider: parseEther("0.0003"), broadcaster: parseEther("0.0003"), account: parseEther("0.0015") };
const BRIDGE = { // Base docs, "Base Contracts" > Ethereum Testnet (Sepolia)
  l1StandardBridge: "0xfd0Bf71F60660E2f608ed56e1659C450eB113120",
  optimismPortal: "0x49f53e41452C74589E85cA1677426Ba426459e85",
  l2StandardBridge: "0x4200000000000000000000000000000000000010",
  maxEth: parseEther("0.01"), keepOnSepolia: parseEther("0.04"), minGasLimit: 200_000,
};

// ---------- chain, official addresses, ABIs ----------
const network = resolveOfficialNetwork(official, baseSepolia.id);
const { factory, implementation } = getOfficialBasicMint(network);
const RPC = { [baseSepolia.id]: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", [sepolia.id]: process.env.RPC_URL || undefined };
const base = createPublicClient({ chain: baseSepolia, transport: http(RPC[baseSepolia.id]) });
const l1 = createPublicClient({ chain: sepolia, transport: http(RPC[sepolia.id]) });
const explorer = { [baseSepolia.id]: "https://sepolia.basescan.org", [sepolia.id]: "https://sepolia.etherscan.io" };
const errorKey = (e) => `${e.name}(${e.inputs.map((i) => i.type).join(",")})`;
const accountErrors = new Set(ABIS.BasicAccount.filter((e) => e.type === "error").map(errorKey));
const accountAbi = [...ABIS.BasicAccount, ...ALL_ERROR_ABI.filter((e) => e.type === "error" && !accountErrors.has(errorKey(e)))];
const factoryAbi = ABIS.BasicFactory;
const bridgeAbi = parseAbi([
  "function depositETH(uint32 _minGasLimit, bytes _extraData) payable",
  "function otherBridge() view returns (address)",
  "function messenger() view returns (address)",
  "function paused() view returns (bool)",
]);

// ---------- deployment log (public values only) ----------
const LOG = new URL("../deployments/bloxchain-base-sepolia.json", import.meta.url);
const log = existsSync(LOG) ? JSON.parse(readFileSync(LOG, "utf8")) : {
  network: { name: "base-sepolia", chainId: baseSepolia.id, explorer: explorer[baseSepolia.id] },
  official: { catalog: network.catalog ?? official.catalog.id, factory, implementation },
  txs: [],
};
const save = () => { mkdirSync(new URL(".", LOG), { recursive: true }); writeFileSync(LOG, `${JSON.stringify(log, null, 2)}\n`); };

// ---------- keys (never printed) ----------
const key = (name) => {
  const raw = (process.env[name] || "").trim();
  return raw ? privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`) : null;
};
function actors() {
  const a = {
    owner: key("PRIVATE_KEY"), agent: key("AGENT_PRIVATE_KEY"), broadcaster: key("BLOXCHAIN_BROADCASTER_KEY"),
    recovery: key("BLOXCHAIN_RECOVERY_KEY"), outsider: key("BLOXCHAIN_OUTSIDER_KEY"),
  };
  for (const [name, account] of Object.entries(a)) if (!account) throw new Error(`Missing key for ${name}; see the env files in the header.`);
  for (const name of ["owner", "agent"]) {
    if (a[name].address !== getAddress(EXPECTED[name])) throw new Error(`${name} key is ${a[name].address}, expected ${EXPECTED[name]}.`);
  }
  const addresses = Object.values(a).map((x) => x.address);
  if (new Set(addresses).size !== addresses.length) throw new Error("The five demo wallets must be distinct.");
  return a;
}

// ---------- helpers ----------
const fmt = (wei) => `${formatEther(wei)} ETH`;
const iso = (sec) => new Date(Number(sec) * 1000).toISOString();
const statusName = (n) => Object.keys(TxStatus).find((k) => TxStatus[k] === Number(n)) ?? String(n);
const wallet = (account, chain = baseSepolia) => createWalletClient({ account, chain, transport: http(RPC[chain.id]) });
const accountAddress = () => { if (!log.account) throw new Error("No account yet: run the mint step."); return getAddress(log.account); };
const read = (functionName, fnArgs = [], readAs) => base.readContract({ address: accountAddress(), abi: accountAbi, functionName, args: fnArgs, account: readAs });

/** Runs a simulation; returns null when it succeeds, or the decoded custom error when it reverts. RPC failures throw. */
async function revertOf(promise) {
  try { await promise; return null; } catch (error) {
    const revert = error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) return { name: revert.data?.errorName ?? revert.signature ?? "unknown", args: revert.data?.args };
    throw error;
  }
}

/** Sends one transaction, waits for it, logs it, and checks the receipt status the step expects. */
async function send({ name, what, from, chain = baseSepolia, to, data = "0x", value = 0n, gas, expect = "success" }) {
  const client = chain.id === baseSepolia.id ? base : l1;
  if (!gas) gas = ((await client.estimateGas({ account: from, to, data, value })) * 13n) / 10n;
  const hash = await wallet(from, chain).sendTransaction({ to, data, value, gas });
  console.log(`${name}: sent ${explorer[chain.id]}/tx/${hash}`);
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 240_000 });
  log.txs.push({
    step: name, what, chainId: chain.id, hash, from: from.address, to: getAddress(to), status: receipt.status,
    block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString(), explorer: `${explorer[chain.id]}/tx/${hash}`,
  });
  save();
  if (receipt.status !== expect) throw new Error(`${name}: receipt ${receipt.status}, expected ${expect}. Stopping.`);
  return receipt;
}

/** Owner-signed meta-transaction, checked against the account's own EIP-712 digest before signing. */
async function signMeta(owner, unsigned) {
  const version = await read("protocolVersion");
  const digest = hashTypedData(buildMetaTxTypedData(unsigned, accountAddress(), baseSepolia.id, version));
  if (digest !== unsigned.message) throw new Error("EIP-712 digest mismatch between the SDK and the account. Stopping.");
  return { ...unsigned, signature: await owner.sign({ hash: unsigned.message }) };
}

function requestArgs(agent) {
  return [agent, TOPUP_WEI, NATIVE, "0x", INNER_GAS_LIMIT, GUARD_CONTROLLER_OPERATION_TYPES.NATIVE_TRANSFER];
}

async function record(txId, owner) {
  const r = await read("getTransaction", [txId], owner);
  return { txId: r.txId, status: statusName(r.status), releaseTime: r.releaseTime, requester: r.params.requester, target: r.params.target, value: r.params.value };
}

// ---------- steps ----------
async function wallets() {
  const file = option("--file");
  if (!file) throw new Error("Pass --file PATH (a git-ignored env file, e.g. web/.env.bloxchain).");
  const keys = { BROADCASTER: generatePrivateKey(), RECOVERY: generatePrivateKey(), OUTSIDER: generatePrivateKey() };
  const lines = ["# Bloxchain demo test wallets (Base Sepolia, testnet only). Never commit or share."];
  for (const [role, pk] of Object.entries(keys)) {
    lines.push(`BLOXCHAIN_${role}_KEY=${pk}`, `BLOXCHAIN_${role}_ADDRESS=${privateKeyToAccount(pk).address}`);
  }
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" }); // refuses to overwrite
  for (const role of Object.keys(keys)) console.log(`${role.toLowerCase()}: ${privateKeyToAccount(keys[role]).address}`);
}

async function status() {
  const a = actors();
  const rows = [["owner (Sepolia)", await l1.getBalance({ address: a.owner.address })]];
  for (const [name, x] of Object.entries(a)) rows.push([name, await base.getBalance({ address: x.address })]);
  if (log.account) rows.push(["account", await base.getBalance({ address: accountAddress() })]);
  for (const [name, wei] of rows) console.log(`${name.padEnd(16)} ${fmt(wei)}`);
  if (!log.account) return console.log("account: not minted");
  const [owner, broadcasters, recovery, timelock, isClone] = await Promise.all([
    read("owner"), read("getBroadcasters"), read("getRecovery"), read("getTimeLockPeriodSec"),
    base.readContract({ address: factory, abi: factoryAbi, functionName: "isClone", args: [accountAddress()] }),
  ]);
  console.log({ account: accountAddress(), isClone, owner, broadcasters, recovery, timelockSec: timelock });
  const roles = await read("getSupportedRoles", [], a.owner.address);
  if (roles.includes(AGENT_ROLE)) {
    console.log({ agentRoleWallets: await read("getAuthorizedWallets", [AGENT_ROLE], a.owner.address) });
  }
  const pending = await read("getPendingTransactions", [], a.owner.address);
  console.log({ pending });
  for (const id of pending) console.log({ open: await record(id, a.owner.address) });
  if (log.request) console.log({ request: await record(BigInt(log.request.txId), a.owner.address) });
}

async function bridge() {
  const { owner } = actors();
  const amount = parseEther(option("--eth") ?? "0.01");
  if (amount <= 0n || amount > BRIDGE.maxEth) throw new Error("Bridge between 0 and 0.01 ETH.");
  const [code, other, messenger, paused, chainId] = await Promise.all([
    l1.getCode({ address: BRIDGE.l1StandardBridge }),
    l1.readContract({ address: BRIDGE.l1StandardBridge, abi: bridgeAbi, functionName: "otherBridge" }),
    l1.readContract({ address: BRIDGE.l1StandardBridge, abi: bridgeAbi, functionName: "messenger" }),
    l1.readContract({ address: BRIDGE.l1StandardBridge, abi: bridgeAbi, functionName: "paused" }),
    l1.getChainId(),
  ]);
  const portal = await l1.readContract({ address: messenger, abi: parseAbi(["function portal() view returns (address)"]), functionName: "portal" });
  console.log({ chainId, bridge: BRIDGE.l1StandardBridge, otherBridge: other, messenger, portal, paused });
  if (chainId !== sepolia.id || !code || code === "0x" || getAddress(other) !== BRIDGE.l2StandardBridge
    || getAddress(portal) !== getAddress(BRIDGE.optimismPortal) || paused) {
    throw new Error("The bridge does not match Base's published Sepolia deployment. Stopping.");
  }
  const data = encodeFunctionData({ abi: bridgeAbi, functionName: "depositETH", args: [BRIDGE.minGasLimit, "0x"] });
  const [balance, latest, pending, gas, fees] = await Promise.all([
    l1.getBalance({ address: owner.address }),
    l1.getTransactionCount({ address: owner.address }), l1.getTransactionCount({ address: owner.address, blockTag: "pending" }),
    l1.estimateGas({ account: owner, to: BRIDGE.l1StandardBridge, data, value: amount }), l1.estimateFeesPerGas(),
  ]);
  const maxCost = ((gas * 13n) / 10n) * fees.maxFeePerGas;
  console.log({ owner: owner.address, sepoliaBalance: fmt(balance), deposit: fmt(amount), maxGasCost: fmt(maxCost), nonce: latest, pendingNonce: pending });
  if (balance - amount - maxCost < BRIDGE.keepOnSepolia) throw new Error("The deposit would leave the owner under 0.04 Sepolia ETH. Stopping.");
  if (pending !== latest) throw new Error("The owner has a pending Sepolia transaction (another job?). Stopping.");
  if (!SEND) return console.log("Simulation passed (estimateGas). Re-run with --send to deposit.");
  const before = await base.getBalance({ address: owner.address });
  await send({ name: "bridge", what: `Owner deposits ${formatEther(amount)} ETH from Sepolia to the same address on Base Sepolia (Base L1StandardBridge.depositETH)`, from: owner, chain: sepolia, to: BRIDGE.l1StandardBridge, data, value: amount });
  console.log("Waiting for the deposit on Base Sepolia (usually a few minutes)...");
  for (let i = 0; i < 60; i++) {
    const now = await base.getBalance({ address: owner.address });
    if (now > before) return console.log(`Owner on Base Sepolia: ${fmt(now)}`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
  console.log("Not credited after 15 minutes; check again with the status step.");
}

async function mint() {
  const { owner, broadcaster, recovery } = actors();
  if (log.account && !args.includes("--force")) throw new Error(`Already minted ${log.account}. Pass --force to mint another.`);
  const [impl, factoryCode] = await Promise.all([
    base.readContract({ address: factory, abi: factoryAbi, functionName: "implementation" }), base.getCode({ address: factory }),
  ]);
  if (!factoryCode || getAddress(impl) !== getAddress(implementation)) throw new Error("The factory does not pin the official BasicAccount. Stopping.");
  const gas = basicFactorySendGasLimit(network);
  const mintArgs = [owner.address, broadcaster.address, recovery.address, TIMELOCK_SEC];
  const { result: predicted } = await base.simulateContract({ account: owner, address: factory, abi: factoryAbi, functionName: "cloneBlox", args: mintArgs, gas });
  const used = await base.estimateContractGas({ account: owner, address: factory, abi: factoryAbi, functionName: "cloneBlox", args: mintArgs });
  console.log({ factory, implementation, owner: owner.address, broadcaster: broadcaster.address, recovery: recovery.address, timelockSec: TIMELOCK_SEC, predicted, estimatedGas: used, sendGas: gas });
  if (!SEND) return console.log("Simulation passed. Re-run with --send to mint.");
  const receipt = await send({
    name: "mint", what: "Owner mints the governed BasicAccount through the official BasicFactory (cloneBlox: owner, broadcaster, recovery, 1-day timelock)",
    from: owner, to: factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "cloneBlox", args: mintArgs }), gas,
  });
  const [event] = parseEventLogs({ abi: factoryAbi, eventName: "BloxCloned", logs: receipt.logs });
  if (!event) throw new Error("No BloxCloned event in the mint receipt. Stopping.");
  Object.assign(log, {
    account: getAddress(event.args.clone), timeLockPeriodSec: Number(TIMELOCK_SEC),
    actors: { owner: owner.address, agent: EXPECTED.agent, broadcaster: broadcaster.address, recovery: recovery.address, outsider: actors().outsider.address },
  });
  save();
  const [code, isClone, accountOwner, timelock] = await Promise.all([
    base.getCode({ address: log.account }), base.readContract({ address: factory, abi: factoryAbi, functionName: "isClone", args: [log.account] }),
    read("owner"), read("getTimeLockPeriodSec"),
  ]);
  const proxy = `0x363d3d373d3d3d363d73${implementation.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3`;
  console.log({ account: log.account, isClone, eip1167: code?.toLowerCase() === proxy, owner: accountOwner, timelockSec: timelock });
  if (!isClone || code?.toLowerCase() !== proxy || getAddress(accountOwner) !== owner.address || timelock !== TIMELOCK_SEC) throw new Error("Minted account failed verification. Stopping.");
}

async function fund() {
  const a = actors();
  const targets = [["agent", a.agent.address], ["outsider", a.outsider.address], ["broadcaster", a.broadcaster.address]];
  if (log.account) targets.push(["account", accountAddress()]);
  const plan = [];
  for (const [name, address] of targets) {
    const balance = await base.getBalance({ address });
    if (balance < FUND[name]) plan.push({ name, address, value: FUND[name] - balance });
  }
  const total = plan.reduce((sum, p) => sum + p.value, 0n);
  const ownerBalance = await base.getBalance({ address: a.owner.address });
  console.log({ ownerBalance: fmt(ownerBalance), sends: plan.map((p) => `${p.name} +${formatEther(p.value)}`), total: fmt(total) });
  if (total + parseEther("0.0002") > ownerBalance) throw new Error("The owner cannot cover these transfers on Base Sepolia. Stopping.");
  for (const p of plan) await base.estimateGas({ account: a.owner, to: p.address, value: p.value }); // simulation
  if (!SEND) return console.log("Simulation passed. Re-run with --send to fund.");
  const purpose = { agent: "gas for its request (later a Uniswap test swap)", outsider: "gas for the rejected request", broadcaster: "gas to relay owner-signed batches and approvals", account: "the lab's payout budget" };
  for (const p of plan) {
    await send({ name: `fund-${p.name}`, what: `Owner sends ${formatEther(p.value)} ETH to the ${p.name}: ${purpose[p.name]}`, from: a.owner, to: p.address, value: p.value });
  }
}

async function roles() {
  const a = actors();
  const account = accountAddress();
  const supported = await read("getSupportedRoles", [], a.owner.address);
  if (supported.includes(AGENT_ROLE)) throw new Error(`Role ${AGENT_ROLE_NAME} already exists; nothing to do.`);
  const reader = new GuardController(base, undefined, account, baseSepolia, a.owner.address);
  const grant = async (role, selector, actions) => ({
    actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    data: encodeAddFunctionToRole(null, null, role, {
      functionSelector: selector, grantedActionsBitmap: toContractValue(createBitmapFromActions(actions)),
      handlerForSelectors: await resolveHandlerForSelectors(reader, selector),
    }),
  });
  const actions = [
    { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(null, null, AGENT_ROLE_NAME, 1n) },
    { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(null, null, AGENT_ROLE, a.agent.address) },
    // The agent may only REQUEST: the handler (executeWithTimeLock) and the execution selector (native transfer).
    await grant(AGENT_ROLE, GC.EXECUTE_WITH_TIMELOCK_SELECTOR, [TxAction.EXECUTE_TIME_DELAY_REQUEST]),
    await grant(AGENT_ROLE, NATIVE, [TxAction.EXECUTE_TIME_DELAY_REQUEST]),
    // The owner reviews: approve or cancel after the timelock, or sign an approval/cancel for the broadcaster.
    await grant(OWNER_ROLE, NATIVE, [TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL, TxAction.SIGN_META_APPROVE, TxAction.SIGN_META_CANCEL]),
    // The broadcaster can only relay what the owner signed.
    await grant(BROADCASTER_ROLE, NATIVE, [TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL]),
  ];
  const params = await read("createMetaTxParams", [account, RBAC.ROLE_CONFIG_BATCH_META_SELECTOR, TxAction.SIGN_META_REQUEST_AND_APPROVE, META_TTL_SEC, META_MAX_GAS_PRICE, a.owner.address], a.owner.address);
  const unsigned = await read("generateUnsignedMetaTransactionForNew", [
    a.owner.address, account, 0n, 0n, RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH, RBAC.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
    roleConfigBatchExecutionParams(null, null, actions), params,
  ], a.owner.address);
  const signed = await signMeta(a.owner, unsigned);
  const call = { account: a.broadcaster, address: account, abi: accountAbi, functionName: "roleConfigBatchRequestAndApprove", args: [signed] };
  await base.simulateContract(call);
  // The relay succeeds even if the batch fails inside the account, so also dry-run the batch itself as the account.
  const inner = await revertOf(base.simulateContract({ account: account, address: account, abi: accountAbi, functionName: "executeRoleConfigBatch", args: [actions] }));
  if (inner) throw new Error(`The role batch would fail inside the account: ${inner.name}. Stopping.`);
  console.log({ role: AGENT_ROLE_NAME, roleHash: AGENT_ROLE, actions: actions.length, signer: a.owner.address, relayer: a.broadcaster.address });
  if (!SEND) return console.log("Simulation passed. Re-run with --send to apply the role batch.");
  const receipt = await send({
    name: "roles", what: `Owner-signed role batch relayed by the broadcaster: create ${AGENT_ROLE_NAME} (1 wallet) for the agent with request-only grants on executeWithTimeLock and native transfer; owner approve/cancel and broadcaster relay grants on native transfer`,
    from: a.broadcaster, to: account, data: encodeFunctionData(call), gas: ((await base.estimateContractGas(call)) * 13n) / 10n,
  });
  const outcomes = readInnerOutcomes(receipt, { address: account });
  console.log({ inner: outcomes.map((o) => `${o.txId}:${o.statusName}`) });
  if (!outcomes.length || outcomes.some((o) => o.status !== TxStatus.COMPLETED)) throw new Error("The role batch did not complete inside the account. Stopping.");
  const [wallets, perms] = await Promise.all([read("getAuthorizedWallets", [AGENT_ROLE], a.owner.address), read("getActiveRolePermissions", [AGENT_ROLE], a.owner.address)]);
  console.log({ agentRoleWallets: wallets, agentPermissions: perms.map((p) => `${p.functionSelector}:${p.grantedActionsBitmap}`) });
  Object.assign(log, { agentRole: { name: AGENT_ROLE_NAME, hash: AGENT_ROLE, wallets } });
  save();
}

async function request() {
  const a = actors();
  const account = accountAddress();
  if (log.request && !args.includes("--force")) throw new Error(`Request #${log.request.txId} already exists. Pass --force for another.`);
  const call = { address: account, abi: accountAbi, functionName: "executeWithTimeLock", args: requestArgs(a.agent.address) };
  const { result: txId } = await base.simulateContract({ ...call, account: a.agent });
  const outsider = await revertOf(base.simulateContract({ ...call, account: a.outsider }));
  console.log({ agentSimulation: `ok, ledger tx #${txId}`, outsiderSimulation: outsider?.name ?? "PASSED (unexpected)", value: fmt(TOPUP_WEI), payee: a.agent.address });
  if (outsider?.name !== "NoPermission") throw new Error("The outsider is not refused with NoPermission. Stopping.");
  if (!SEND) return console.log("Simulation passed. Re-run with --send to submit the agent's request.");
  // The first request is the evidence on /transparency (log.request); later ones (--force) go to log.requests.
  const extra = Boolean(log.request);
  const receipt = await send({
    name: extra ? "request-extra" : "request", what: `ALLOWED: the agent (concierge.labagents.eth) requests a ${formatEther(TOPUP_WEI)} ETH top-up to itself with executeWithTimeLock (native transfer); queued for the owner`,
    from: a.agent, to: account, data: encodeFunctionData(call), gas: ((await base.estimateContractGas({ ...call, account: a.agent })) * 13n) / 10n,
  });
  const ledgerId = txIdFromReceipt(receipt, { address: account });
  const r = await record(ledgerId, a.owner.address);
  console.log({ ledgerId, status: r.status, releaseTime: iso(r.releaseTime), target: r.target, value: fmt(r.value) });
  if (r.status !== "PENDING" || getAddress(r.target) !== a.agent.address || r.value !== TOPUP_WEI) throw new Error("The request record does not match. Stopping.");
  const entry = { txId: ledgerId.toString(), hash: receipt.transactionHash, valueWei: TOPUP_WEI.toString(), payee: a.agent.address, releaseTime: Number(r.releaseTime), releaseTimeIso: iso(r.releaseTime) };
  if (extra) (log.requests ??= []).push(entry);
  else log.request = entry;
  save();
  if (extra) console.log(`Approve it live with: approve --id ${ledgerId} --meta --send`);
}

async function reject() {
  const a = actors();
  const account = accountAddress();
  if (!log.request) throw new Error("Run the request step first: the rejection replays its exact calldata.");
  const allowed = await base.getTransaction({ hash: log.request.hash });
  const call = { address: account, abi: accountAbi, functionName: "executeWithTimeLock", args: requestArgs(a.agent.address) };
  if (allowed.input !== encodeFunctionData(call)) throw new Error("The recorded request does not match the demo calldata. Stopping.");
  const replay = await revertOf(base.simulateContract({ ...call, account: a.outsider }));
  console.log({ sameCalldataAs: log.request.hash, outsider: a.outsider.address, simulation: replay ? `${replay.name}(${replay.args?.join(",")})` : "PASSED (unexpected)" });
  if (replay?.name !== "NoPermission") throw new Error("The outsider's identical request is not refused with NoPermission. Stopping.");
  if (!SEND) return console.log("Simulation reverts NoPermission as expected. Re-run with --send to put the rejection on chain.");
  const receipt = await send({
    name: "reject", what: "REJECTED: a wallet with no role sends the identical executeWithTimeLock call; the account reverts NoPermission(caller)",
    from: a.outsider, to: account, data: allowed.input, gas: 200_000n, expect: "reverted",
  });
  const prior = await revertOf(base.simulateContract({ ...call, account: a.outsider, blockNumber: receipt.blockNumber - 1n }));
  console.log({ replayAtPriorBlock: prior?.name });
  if (prior?.name !== "NoPermission") throw new Error("Replay at the prior block did not decode NoPermission.");
}

async function selfApprove() {
  const a = actors();
  const account = accountAddress();
  if (!log.request) throw new Error("Run the request step first.");
  const call = { address: account, abi: accountAbi, functionName: "approveTimeLockExecution", args: [BigInt(log.request.txId)] };
  const result = await revertOf(base.simulateContract({ ...call, account: a.agent }));
  console.log({ agentApprovesOwnRequest: result ? `${result.name}(${result.args?.join(",")})` : "PASSED (unexpected)" });
  if (result?.name !== "NoPermission") throw new Error("The agent's self-approval is not refused with NoPermission. Stopping.");
  if (!SEND) return console.log("Simulation reverts NoPermission as expected. Re-run with --send to put it on chain.");
  await send({
    name: "self-approve", what: `REJECTED: the agent tries to approve its own request #${log.request.txId} (approveTimeLockExecution); the account reverts NoPermission(caller)`,
    from: a.agent, to: account, data: encodeFunctionData(call), gas: 200_000n, expect: "reverted",
  });
}

async function approve() {
  const a = actors();
  const account = accountAddress();
  if (!log.request) throw new Error("Run the request step first.");
  // --id N approves another request (a later demo request, or one the app's agent filed); default: the evidence request.
  const txId = BigInt(option("--id") ?? log.request.txId);
  const evidence = txId === BigInt(log.request.txId);
  const before = await record(txId, a.owner.address);
  // No payee whitelist for native transfers in Bloxchain 1.1.0, so the owner checks it here before approving.
  if (getAddress(before.requester) !== a.agent.address || getAddress(before.target) !== a.agent.address || before.value > TOPUP_WEI) {
    throw new Error(`Request #${txId} is not the agent's own top-up of at most ${fmt(TOPUP_WEI)}. Not approving.`);
  }
  const [budget, agentBefore, block] = await Promise.all([base.getBalance({ address: account }), base.getBalance({ address: a.agent.address }), base.getBlock()]);
  console.log({ txId, status: before.status, releaseTime: iso(before.releaseTime), now: iso(block.timestamp), budget: fmt(budget), value: fmt(before.value) });
  if (before.status !== "PENDING") throw new Error("The request is not pending.");
  if (budget < before.value) throw new Error("The account cannot cover the payout; run the fund step.");
  let call, from, what;
  if (args.includes("--meta")) {
    const params = await read("createMetaTxParams", [account, GC.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR, TxAction.SIGN_META_APPROVE, META_TTL_SEC, META_MAX_GAS_PRICE, a.owner.address], a.owner.address);
    const unsigned = await read("generateUnsignedMetaTransactionForExisting", [txId, params], a.owner.address);
    const signed = await signMeta(a.owner, unsigned);
    call = { address: account, abi: accountAbi, functionName: "approveTimeLockExecutionWithMetaTx", args: [signed] };
    from = a.broadcaster;
    what = `Owner signs the approval of request #${txId}; the broadcaster relays it (approveTimeLockExecutionWithMetaTx) and the account pays the agent`;
  } else {
    if (block.timestamp < before.releaseTime) {
      console.log(`Timelock: the owner can approve directly from ${iso(before.releaseTime)}. Use --meta to approve now with the owner's signature.`);
      return;
    }
    call = { address: account, abi: accountAbi, functionName: "approveTimeLockExecution", args: [txId] };
    from = a.owner;
    what = `Owner approves request #${txId} after the 1-day timelock (approveTimeLockExecution); the account pays the agent`;
  }
  await base.simulateContract({ ...call, account: from });
  if (!SEND) return console.log(`Simulation passed (${call.functionName}). Re-run with --send to approve.`);
  const receipt = await send({ name: evidence ? "approve" : "approve-extra", what, from, to: account, data: encodeFunctionData(call), gas: ((await base.estimateContractGas({ ...call, account: from })) * 13n) / 10n });
  const outcomes = readInnerOutcomes(receipt, { address: account });
  const after = await record(txId, a.owner.address);
  // Balance change across the approval's own block, so other agent activity does not blur it.
  const [atBlock, beforeBlock] = await Promise.all([
    base.getBalance({ address: a.agent.address, blockNumber: receipt.blockNumber }),
    base.getBalance({ address: a.agent.address, blockNumber: receipt.blockNumber - 1n }),
  ]).catch(() => [agentBefore, agentBefore]);
  console.log({ inner: outcomes.map((o) => `${o.txId}:${o.statusName}`), status: after.status, agentGain: fmt(atBlock - beforeBlock) });
  if (after.status !== "COMPLETED") throw new Error(`Request #${txId} ended ${after.status}.`);
  let entry = evidence ? log.request : log.requests?.find((r) => r.txId === txId.toString());
  if (!entry) (log.requests ??= []).push(entry = { txId: txId.toString(), valueWei: before.value.toString(), payee: before.target, releaseTime: Number(before.releaseTime), releaseTimeIso: iso(before.releaseTime) });
  Object.assign(entry, { approvedBy: receipt.transactionHash, status: after.status, agentBalanceDeltaWei: (atBlock - beforeBlock).toString() });
  save();
}

const steps = { wallets, status, bridge, mint, fund, roles, request, reject, "self-approve": selfApprove, approve };
if (!steps[step]) {
  console.error(`Usage: particle-demo.mjs ${Object.keys(steps).join("|")} [--send]`);
  process.exitCode = 1;
} else {
  await steps[step]();
}
