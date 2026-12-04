// Unit tests for personal buyer agents (no network, no chain):
//   cd web && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test scripts/user-agents.test.mjs
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

register("./ts-paths.mjs", import.meta.url);
process.env.AGENT_KEYS_SECRET = "test-secret-that-is-long-enough-0123456789";
process.env.ENS_PARENT_NAME = "labagents.eth";

const { encryptKey, decryptKey } = await import("../src/lib/user-agents/store.ts");
const { labelProblem, resolverSalt } = await import("../src/lib/user-agents/ens.ts");
const { effectiveMaxPerRun, getAgentFor, houseAgent } = await import("../src/lib/buyer.ts");

test("agent keys round-trip and are bound to owner and address", () => {
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  const owner = "0x00000000000000000000000000000000000000aa";
  const sealed = encryptKey(key, owner, address);
  assert.ok(!JSON.stringify(sealed).includes(key.slice(2)));
  const record = { version: 1, owner, label: "x", name: "x", address, maxPerRun: "1.00", createdAt: "", key: sealed };
  assert.equal(decryptKey(record), key);
  // Moving the ciphertext to another wallet's record fails authentication.
  assert.throws(() => decryptKey({ ...record, owner: "0x00000000000000000000000000000000000000bb" }));
  assert.throws(() => decryptKey({ ...record, key: { ...sealed, data: Buffer.from("tampered").toString("base64") } }));
});

test("labels: 3-20 of a-z, 0-9 and single hyphens; reserved words refused", () => {
  for (const ok of ["abc", "my-lab", "lab-42", "a".repeat(20)]) assert.equal(labelProblem(ok), null, ok);
  for (const bad of ["ab", "a".repeat(21), "My-Lab", "-lab", "lab-", "a--b", "lab.eth", "lab_1", "concierge", "gcms-profile", "agents", 42]) {
    assert.notEqual(labelProblem(bad), null, String(bad));
  }
});

test("spending limit: the ENS record, never above the cap, stored choice as fallback", () => {
  assert.equal(effectiveMaxPerRun("0.50", "1.00", "2.00"), "0.50");
  assert.equal(effectiveMaxPerRun("1000", "1.00", "2.00"), "2.00");
  assert.equal(effectiveMaxPerRun(null, "1.00", "2.00"), "1.00");
  assert.equal(effectiveMaxPerRun("lots", "1.00", "2.00"), "1.00");
  assert.equal(effectiveMaxPerRun("-1", "0.50", "2.00"), "0.50");
  assert.equal(effectiveMaxPerRun("0.125", "1.00", "2.00"), "0.125");
  assert.equal(effectiveMaxPerRun("1", "1.00", "2.00"), "1.00");
});

test("resolver salt depends on owner and agent", () => {
  const a = "0x0000000000000000000000000000000000000001";
  const b = "0x0000000000000000000000000000000000000002";
  const name = "my-lab.agents.labagents.eth";
  assert.notEqual(resolverSalt(name, a, b), resolverSalt(name, b, b));
  assert.notEqual(resolverSalt(name, a, a), resolverSalt(name, a, b));
});

test("with USER_AGENTS off, everyone gets the house agent", async () => {
  delete process.env.USER_AGENTS;
  const agent = await getAgentFor("0x00000000000000000000000000000000000000aa");
  assert.equal(agent.kind, "house");
  assert.equal(agent, houseAgent());
});
