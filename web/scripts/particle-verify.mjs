// Runs the /sponsors ParticleCS check (src/lib/particle.ts) locally against Base Sepolia, then checks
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
console.log("\nVercel env (public values):");
for (const [k, v] of Object.entries(env)) if (v) console.log(`${k}=${v}`);
