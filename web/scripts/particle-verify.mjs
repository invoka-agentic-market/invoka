// Runs the /transparency ParticleCS check (src/lib/particle.ts) locally against Base Sepolia, then checks
// that wrong evidence is not accepted. Sends nothing and needs no keys. Needs Node 22.18+.
//
//   cd web
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/particle-verify.mjs
//
// The BLOXCHAIN_* values come from the environment, or else from deployments/bloxchain-base-sepolia.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./ts-paths.mjs", import.meta.url);
// particle.ts imports a JSON file the way Next.js does (no import attribute); serve it as a module here.
register(`data:text/javascript,${encodeURIComponent(`
import { readFile } from "node:fs/promises";
export async function load(url, context, next) {
  if (url.endsWith(".json") && !context.importAttributes?.type) {
    return { format: "module", source: "export default " + await readFile(new URL(url), "utf8"), shortCircuit: true };
  }
  return next(url, context);
}`)}`);

const log = JSON.parse(readFileSync(new URL("../deployments/bloxchain-base-sepolia.json", import.meta.url), "utf8"));
const hash = (step) => log.txs.find((tx) => tx.step === step)?.hash;
const env = {
  BLOXCHAIN_DEMO_ACCOUNT: process.env.BLOXCHAIN_DEMO_ACCOUNT || log.account,
  BLOXCHAIN_ALLOWED_TX: process.env.BLOXCHAIN_ALLOWED_TX || hash("request"),
  BLOXCHAIN_REJECTED_TX: process.env.BLOXCHAIN_REJECTED_TX || hash("reject"),
  BLOXCHAIN_SELF_APPROVAL_TX: process.env.BLOXCHAIN_SELF_APPROVAL_TX || hash("self-approve") || "",
  BLOXCHAIN_APPROVAL_TX: process.env.BLOXCHAIN_APPROVAL_TX || hash("approve") || "",
};
const { verifyParticle } = await import("../src/lib/particle.ts");
const run = async (overrides = {}) => {
  Object.assign(process.env, env, overrides);
  return verifyParticle();
};

const result = await run();
console.log(JSON.stringify(result, null, 2));
assert.equal(result.status, "receipts-verified", "the configured evidence must verify");
assert.equal(result.request?.nativeTransfer, true);
if (env.BLOXCHAIN_SELF_APPROVAL_TX) assert.ok(result.selfApproval, "the self-approval rejection must verify");
if (env.BLOXCHAIN_APPROVAL_TX) {
  assert.ok(result.approval, "the owner's approval must verify");
  assert.equal(result.request?.status, "COMPLETED", "the approved request must be COMPLETED in the ledger");
}
// The agent role may only request: no approve, cancel or execute action on any function.
assert.ok(result.policy?.grants.length, "the agent role's policy must be readable");
for (const grant of result.policy.grants) assert.deepEqual(grant.actions, ["EXECUTE_TIME_DELAY_REQUEST"], `agent grant on ${grant.function}`);

// Wrong evidence must not verify.
const checks = [
  ["hashes swapped", { BLOXCHAIN_ALLOWED_TX: env.BLOXCHAIN_REJECTED_TX, BLOXCHAIN_REJECTED_TX: env.BLOXCHAIN_ALLOWED_TX }, "evidence-required"],
  ["rejected = allowed", { BLOXCHAIN_REJECTED_TX: env.BLOXCHAIN_ALLOWED_TX }, "evidence-required"],
  ["self-approval as the rejection", { BLOXCHAIN_REJECTED_TX: env.BLOXCHAIN_SELF_APPROVAL_TX || "0x" }, "evidence-required"],
  ["factory as the account", { BLOXCHAIN_DEMO_ACCOUNT: result.factory }, "unverified-account"],
  ["no account", { BLOXCHAIN_DEMO_ACCOUNT: "" }, "setup-required"],
];
for (const [name, overrides, expected] of checks) {
  const { status } = await run(overrides);
  assert.equal(status, expected, name);
  console.log(`ok: ${name} -> ${status}`);
}
// A wrong approval must not show as the owner's approval.
const approvalChecks = [
  ["approval = the agent's request", { BLOXCHAIN_APPROVAL_TX: env.BLOXCHAIN_ALLOWED_TX }],
  ["approval = the reverted self-approval", { BLOXCHAIN_APPROVAL_TX: env.BLOXCHAIN_SELF_APPROVAL_TX || "0x" }],
  ["approval = the role batch", { BLOXCHAIN_APPROVAL_TX: hash("roles") || "0x" }],
];
for (const [name, overrides] of approvalChecks) {
  const { status, approval } = await run(overrides);
  assert.equal(status, "receipts-verified", name);
  assert.equal(approval, null, name);
  console.log(`ok: ${name} -> not an approval`);
}
console.log("\nVercel env (public values):");
for (const [k, v] of Object.entries(env)) if (v) console.log(`${k}=${v}`);
