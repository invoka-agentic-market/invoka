// End-to-end check of the Approvals page's server routes (/api/approvals, /prepare, /relay) against a
// running local server, signing exactly as the owner's browser wallet would (EIP-712 signTypedData).
//
//   cd web
//   # terminal 1: the app with the relayer key and a known session secret
//   SESSION_SECRET=<test value> pnpm start            # env: BLOXCHAIN_DEMO_ACCOUNT, BLOXCHAIN_BROADCASTER_KEY
//   # terminal 2: same SESSION_SECRET; owner key (ens/.env) and the outsider test key (.env.bloxchain)
//   SESSION_SECRET=<test value> node --env-file=../ens/.env --env-file=.env.bloxchain \
//     scripts/approvals-check.mjs --url http://localhost:3000 --id N [--send]
//
// Without --send it only checks the refusals and dry-runs the owner's approval and cancel (nothing is
// sent). With --send it then approves request N through /relay, waits for the receipt, checks the
// request is COMPLETED and the payee gained the amount, and logs the tx in deployments/bloxchain-base-sepolia.json.
// Keys are never printed. SESSION_SECRET lets this script mint the same sign-in cookies the server issues.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { createPublicClient, formatEther, getAddress, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

register("./ts-paths.mjs", import.meta.url);
const { reviveTypedData } = await import("../src/lib/typed-data.ts");

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const SEND = args.includes("--send");
const url = (option("--url") ?? "http://localhost:3000").replace(/\/$/, "");
const id = option("--id");
if (!id || !/^[0-9]+$/.test(id)) throw new Error("Pass --id N (a pending request you created for this test).");

const key = (name) => {
  const raw = (process.env[name] || "").trim();
  if (!raw) throw new Error(`Missing ${name} in the environment.`);
  return privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`);
};
const owner = key("PRIVATE_KEY");
const outsider = key("BLOXCHAIN_OUTSIDER_KEY");
const secret = process.env.SESSION_SECRET;
if (!secret) throw new Error("Set SESSION_SECRET to the running server's value.");

/** The same cookie lib/session.ts sets after Sign-In with Ethereum. */
function cookieFor(address) {
  const payload = Buffer.from(JSON.stringify({ address: address.toLowerCase(), exp: Date.now() + 3_600_000 })).toString("base64url");
  return `invoka_session=${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

async function api(path, { as, body } = {}) {
  const res = await fetch(`${url}${path}`, {
    method: body ? "POST" : "GET",
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(as ? { cookie: cookieFor(as.address) } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

const ok = (label) => console.log(`ok   ${label}`);

// 1. Anyone can read the list; only the owner is told they may decide.
const anon = await api("/api/approvals");
assert.equal(anon.status, 200);
assert.equal(anon.data.available, true, "the account must be readable");
assert.equal(anon.data.viewerIsOwner, false);
assert.equal(anon.data.relayReady, true, "the server needs BLOXCHAIN_BROADCASTER_KEY of the account's broadcaster");
const request = anon.data.pending.find((r) => r.id === id);
assert.ok(request, `request #${id} must be pending`);
assert.equal(request.approvable, true, `request #${id} must pass the server's checks`);
ok(`list: #${id} pending, ${formatEther(BigInt(request.valueWei))} ETH to ${request.payee}; signed-out viewer is not the owner`);
const asOwner = await api("/api/approvals", { as: owner });
assert.equal(asOwner.data.viewerIsOwner, true);
assert.equal(getAddress(asOwner.data.owner), owner.address);
ok("list: the owner's session is recognised (owner read on chain)");

// 2. A non-owner session is refused at both steps, and a signed-out one too.
for (const [path, body] of [["/api/approvals/prepare", { id, decision: "approve" }], ["/api/approvals/relay", { id, decision: "approve", params: {}, signature: "0x" }]]) {
  const r = await api(path, { as: outsider, body });
  assert.equal(r.status, 403, `${path} as a non-owner: ${JSON.stringify(r.data)}`);
  const s = await api(path, { body });
  assert.equal(s.status, 401, `${path} signed out: ${JSON.stringify(s.data)}`);
}
ok("non-owner session refused (403) and signed-out refused (401) on prepare and relay");

// 3. The owner prepares; the typed data is what a wallet signs.
const prepare = async (decision) => {
  const r = await api("/api/approvals/prepare", { as: owner, body: { id, decision } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const approval = await prepare("approve");
const typed = reviveTypedData(approval.typedData);
assert.equal(typed.domain.chainId, baseSepolia.id);
assert.equal(typed.message.params.signer, owner.address);
ok(`prepare: EIP-712 ${typed.primaryType} for #${id}, domain ${typed.domain.name} ${typed.domain.version}, deadline ${typed.message.params.deadline}`);

// 4. A signature from another wallet is refused, even inside the owner's session.
const foreign = await outsider.signTypedData(typed);
const refused = await api("/api/approvals/relay", { as: owner, body: { id, decision: "approve", params: approval.params, signature: foreign } });
assert.equal(refused.status, 403, JSON.stringify(refused.data));
ok(`non-owner signature refused: "${refused.data.error}"`);

// 5. The owner's signature, relayed by a non-owner session: refused.
const signature = await owner.signTypedData(typed);
const wrongSession = await api("/api/approvals/relay", { as: outsider, body: { id, decision: "approve", params: approval.params, signature } });
assert.equal(wrongSession.status, 403, JSON.stringify(wrongSession.data));
ok("owner's signature from a non-owner session refused");

// 6. Tampered parameters (another action) are refused before relaying.
const tampered = await api("/api/approvals/relay", { as: owner, body: { id, decision: "approve", params: { ...approval.params, action: "5" }, signature } });
assert.equal(tampered.status, 400, JSON.stringify(tampered.data));
ok("tampered signed parameters refused");

// 7. Dry runs: the account accepts the owner's approval and cancel (eth_call as the broadcaster, nothing sent).
const dry = await api("/api/approvals/relay", { as: owner, body: { id, decision: "approve", params: approval.params, signature, dryRun: true } });
assert.equal(dry.status, 200, JSON.stringify(dry.data));
const cancel = await prepare("cancel");
const cancelSig = await owner.signTypedData(reviveTypedData(cancel.typedData));
const dryCancel = await api("/api/approvals/relay", { as: owner, body: { id, decision: "cancel", params: cancel.params, signature: cancelSig, dryRun: true } });
assert.equal(dryCancel.status, 200, JSON.stringify(dryCancel.data));
ok("dry run: the account would accept the owner's signed approval and signed cancel");

if (!SEND) {
  console.log("Checks passed. Re-run with --send to approve the request through /relay.");
  process.exit(0);
}

// 8. The real approval, through the same route the page calls.
const relayed = await api("/api/approvals/relay", { as: owner, body: { id, decision: "approve", params: approval.params, signature } });
assert.equal(relayed.status, 200, JSON.stringify(relayed.data));
console.log(`sent ${relayed.data.link}`);
assert.equal(relayed.data.confirmed, true, "no receipt yet; check the link");
assert.equal(relayed.data.status, "COMPLETED");

const client = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org") });
const receipt = await client.getTransactionReceipt({ hash: relayed.data.hash });
const [after, before] = await Promise.all([
  client.getBalance({ address: request.payee, blockNumber: receipt.blockNumber }),
  client.getBalance({ address: request.payee, blockNumber: receipt.blockNumber - 1n }),
]);
assert.equal(after - before, BigInt(request.valueWei), "the payee must gain exactly the requested amount");
const tx = await client.getTransaction({ hash: relayed.data.hash });
ok(`approved: #${id} COMPLETED in block ${receipt.blockNumber}; ${request.payee} +${formatEther(after - before)} ETH; relayed by ${tx.from}`);

const logUrl = new URL("../deployments/bloxchain-base-sepolia.json", import.meta.url);
const log = JSON.parse(readFileSync(logUrl, "utf8"));
log.txs.push({
  step: "approve-app",
  what: `Owner approves request #${id} from the Approvals page's code path: the owner signs the EIP-712 approval, /api/approvals/relay checks it and the broadcaster relays approveTimeLockExecutionWithMetaTx; the account pays the agent`,
  chainId: baseSepolia.id, hash: relayed.data.hash, from: getAddress(tx.from), to: getAddress(tx.to), status: receipt.status,
  block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString(), explorer: relayed.data.link,
});
const entry = (log.requests ??= []).find((r) => r.txId === id);
if (entry) Object.assign(entry, { approvedBy: relayed.data.hash, approvedVia: "/api/approvals/relay", status: "COMPLETED", agentBalanceDeltaWei: (after - before).toString() });
writeFileSync(logUrl, `${JSON.stringify(log, null, 2)}\n`);
ok("logged in deployments/bloxchain-base-sepolia.json");
