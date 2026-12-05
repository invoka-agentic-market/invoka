// Unit tests for the buyer agent's pre-payment checks (src/lib/trust.ts) and the web path that uses
// them (choosePayment / checkPayment in src/lib/x402.ts). No network, no chain, nothing is signed.
//   cd web && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test scripts/trust.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

register("./ts-paths.mjs", import.meta.url);
process.env.ENS_PARENT_NAME = "invoka.eth";
process.env.AGENT_MAX_PER_RUN = "2.00";
delete process.env.AGENT_PRIVATE_KEY;

const { checkBeforePaying, formatChecklist, PaymentRefused } = await import("../src/lib/trust.ts");
const { checkPayment, choosePayment } = await import("../src/lib/x402.ts");

const NAME = "gcms-profile.invoka.eth";
const PAYEE = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const CODE = "a".repeat(64);
const TAMPERED = "b".repeat(64);

const option = (over = {}) => ({
  scheme: "exact",
  network: "eip155:84532",
  amount: "500000",
  asset: USDC,
  payTo: PAYEE,
  maxTimeoutSeconds: 300,
  ...over,
});
const input = (over = {}) => ({
  name: NAME,
  onEns: true,
  ens: { address: PAYEE, price: "0.50 USDC", network: "eip155:84532", token: USDC, decimals: 6, symbol: "USDC", code: CODE },
  runningCode: CODE,
  request: { x402Version: 2, accepts: [option()] },
  maxPerRun: "2.00",
  networks: ["eip155:84532"],
  ...over,
});
const failedIds = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);
const mismatch = (r, id) => r.checks.find((c) => c.id === id).mismatches;

test("the copies in web and ens are identical", () => {
  const web = readFileSync(new URL("../src/lib/trust.ts", import.meta.url), "utf8");
  const ens = readFileSync(new URL("../../ens/src/trust.ts", import.meta.url), "utf8");
  assert.equal(ens, web, "ens/src/trust.ts and web/src/lib/trust.ts must stay identical");
});

test("all four checks pass: the agent gets the option to sign", () => {
  const r = checkBeforePaying(input());
  assert.equal(r.ok, true);
  assert.deepEqual(r.checks.map((c) => [c.id, c.ok]), [["name", true], ["code", true], ["terms", true], ["cap", true]]);
  assert.equal(r.option.payTo, PAYEE);
  assert.equal(r.reason, null);
  assert.match(formatChecklist(r), /All checks passed/);
});

test("refuses: the name is not on ENS", () => {
  const r = checkBeforePaying(input({ onEns: false }));
  assert.equal(r.ok, false);
  assert.equal(r.option, null);
  assert.deepEqual(failedIds(r), ["name"]);
  assert.deepEqual(mismatch(r, "name")[0], { field: "ENS name", ens: "not published", service: NAME });
});

test("a local draft passes the name check only with allowDraft", () => {
  assert.equal(checkBeforePaying(input({ onEns: false, allowDraft: true })).ok, true);
});

test("refuses: the name has no addr record", () => {
  const r = checkBeforePaying(input({ ens: { ...input().ens, address: null } }));
  assert.ok(failedIds(r).includes("name"));
  assert.ok(failedIds(r).includes("terms"), "no payee on ENS means no payTo can match");
});

test("refuses: the running code differs from the code hash on ENS (both values shown)", () => {
  const r = checkBeforePaying(input({ runningCode: TAMPERED }));
  assert.deepEqual(failedIds(r), ["code"]);
  assert.deepEqual(mismatch(r, "code"), [{ field: "code hash", ens: CODE, service: TAMPERED }]);
  assert.match(r.reason, /running code matches ens failed/);
  assert.match(formatChecklist(r), /REFUSED TO PAY/);
});

test("refuses: the service reports no code hash, or ENS publishes none", () => {
  assert.deepEqual(failedIds(checkBeforePaying(input({ runningCode: null }))), ["code"]);
  assert.deepEqual(failedIds(checkBeforePaying(input({ ens: { ...input().ens, code: null } }))), ["code"]);
});

test("refuses: the 402 asks a higher price than ENS", () => {
  const r = checkBeforePaying(input({ request: { x402Version: 2, accepts: [option({ amount: "1500000" })] } }));
  assert.deepEqual(failedIds(r), ["terms"]);
  assert.deepEqual(mismatch(r, "terms"), [{ field: "price", ens: "0.50 USDC", service: "1.50 USDC" }]);
});

test("refuses: the 402 pays a different wallet than the ENS addr", () => {
  const r = checkBeforePaying(input({ request: { x402Version: 2, accepts: [option({ payTo: OTHER })] } }));
  assert.deepEqual(failedIds(r), ["terms"]);
  assert.deepEqual(mismatch(r, "terms"), [{ field: "payee", ens: PAYEE, service: OTHER }]);
});

test("refuses: another network or token than ENS", () => {
  const net = checkBeforePaying(input({ request: { x402Version: 2, accepts: [option({ network: "eip155:8453" })] } }));
  assert.equal(mismatch(net, "terms")[0].field, "network");
  const token = checkBeforePaying(input({ request: { x402Version: 2, accepts: [option({ asset: OTHER })] } }));
  assert.deepEqual(mismatch(token, "terms"), [{ field: "token", ens: USDC, service: OTHER }]);
});

test("picks the matching option when the service offers several", () => {
  const r = checkBeforePaying(input({ request: { x402Version: 2, accepts: [option({ payTo: OTHER }), option()] } }));
  assert.equal(r.ok, true);
  assert.equal(r.option.payTo, PAYEE);
});

test("refuses: no 402 terms, or a different x402 version", () => {
  assert.deepEqual(failedIds(checkBeforePaying(input({ request: null }))), ["terms", "cap"]);
  assert.equal(mismatch(checkBeforePaying(input({ request: { x402Version: 1, accepts: [option()] } })), "terms")[0].field, "x402 version");
});

test("refuses: the price on ENS is above the agent's cap", () => {
  const r = checkBeforePaying(input({
    ens: { ...input().ens, price: "5.00 USDC" },
    request: { x402Version: 2, accepts: [option({ amount: "5000000" })] },
  }));
  assert.deepEqual(failedIds(r), ["cap"]);
  assert.deepEqual(mismatch(r, "cap"), [{ field: "amount", ens: "≤ 2.00 USDC (agent cap)", service: "5.00 USDC" }]);
});

test("every failed check is reported, not just the first", () => {
  const r = checkBeforePaying(input({
    runningCode: TAMPERED,
    request: { x402Version: 2, accepts: [option({ payTo: OTHER, amount: "3000000" })] },
  }));
  assert.deepEqual(failedIds(r), ["code", "terms", "cap"]);
});

// The web path: a ServiceEntry as lib/ens.ts builds it.
const service = (over = {}) => ({
  name: NAME,
  label: "gcms-profile",
  onEns: true,
  records: { "xyz.invoka.code": CODE },
  manifest: { code_sha256: CODE },
  address: PAYEE,
  price: "0.50 USDC",
  payment: { network: "eip155:84532", chain: 84532, token: USDC, symbol: "USDC", decimals: 6 },
  payeeMismatch: false,
  trackRecord: null,
  codeMatchesEns: true,
  ...over,
});
const required = (over = {}) => ({ x402Version: 2, accepts: [option(over)] });
const payer = { name: "concierge.invoka.eth", maxPerRun: "2.00" };

test("web: choosePayment returns the option when everything matches", () => {
  assert.equal(choosePayment(required(), service(), payer).payTo, PAYEE);
});

test("web: a tampered service (manifest hash ≠ ENS) is refused with the checklist", () => {
  assert.throws(
    () => choosePayment(required(), service({ manifest: { code_sha256: TAMPERED } }), payer),
    (err) => {
      assert.ok(err instanceof PaymentRefused);
      assert.deepEqual(failedIds(err.trust), ["code"]);
      assert.equal(err.trust.option, null);
      return true;
    },
  );
});

test("web: checkPayment refuses a higher price, a different payee and an amount above the payer's cap", () => {
  assert.deepEqual(failedIds(checkPayment(required({ amount: "900000" }), service(), payer)), ["terms"]);
  assert.deepEqual(failedIds(checkPayment(required({ payTo: OTHER }), service(), payer)), ["terms"]);
  assert.deepEqual(failedIds(checkPayment(required(), service(), { ...payer, maxPerRun: "0.10" })), ["cap"]);
});

test("third-party: a seller's declared hash passes, a contradicting reported hash refuses", () => {
  const declared = checkBeforePaying(input({ thirdParty: true, runningCode: null }));
  assert.equal(declared.ok, true);
  assert.match(declared.checks.find((c) => c.id === "code").detail, /declared by the seller/);
  const none = checkBeforePaying(input({ thirdParty: true, runningCode: null, ens: { ...input().ens, code: null } }));
  assert.equal(none.ok, true);
  const contradicted = checkBeforePaying(input({ thirdParty: true, runningCode: TAMPERED }));
  assert.deepEqual(failedIds(contradicted), ["code"]);
  const wrongPayee = checkBeforePaying(input({ thirdParty: true, runningCode: null, request: { x402Version: 2, accepts: [option({ payTo: OTHER })] } }));
  assert.deepEqual(failedIds(wrongPayee), ["terms"]);
});
