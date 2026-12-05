// The CLI/MCP/A2A side of the pre-payment checks: checkService reads the running code hash from the
// service's manifest and runs trust.ts. Network is mocked; nothing is signed.
//   cd ens && ./node_modules/.bin/tsx --test src/trust.test.ts
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { checkService, endpoint, refusal, type ServiceInfo } from "./discovery.js";
import type { PaymentRequired } from "./x402.js";

const NAME = "gcms-profile.invoka.eth";
const PAYEE = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const CODE = "a".repeat(64);
const MANIFEST = "https://invoka.example/services/gcms-profile";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.USE_LOCAL_API;
});
/** The service's manifest reports this code hash. */
function serveManifest(code: string | null) {
  globalThis.fetch = (async (url: string | URL) => {
    assert.equal(String(url), MANIFEST);
    return new Response(JSON.stringify(code ? { code_sha256: code } : {}), { status: 200 });
  }) as typeof fetch;
}

const info = (over: Partial<ServiceInfo> = {}): ServiceInfo => ({
  name: NAME,
  records: { "agent-endpoint[web]": MANIFEST, "xyz.invoka.code": CODE, "xyz.invoka.price": "0.50 USDC" },
  service: { v: 1, input: "mzML", files: "1", run: `${MANIFEST}/run-from-urls` },
  address: PAYEE,
  price: "0.50 USDC",
  payment: { protocol: "x402", network: "eip155:84532", token: USDC, decimals: 6 },
  paymentPreference: null,
  identity: null,
  ...over,
});
const required = (over: Record<string, unknown> = {}): PaymentRequired => ({
  x402Version: 2,
  accepts: [{
    scheme: "exact", network: "eip155:84532", amount: "500000", asset: USDC, payTo: PAYEE, maxTimeoutSeconds: 300, ...over,
  } as PaymentRequired["accepts"][number]],
});
const failed = (r: { checks: { id: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.id);

test("passes when ENS, the manifest and the 402 agree", async () => {
  serveManifest(CODE);
  const r = await checkService(info(), required());
  assert.equal(r.ok, true);
  assert.equal(r.option?.payTo, PAYEE);
});

test("refuses when the running code hash differs from ENS", async () => {
  serveManifest("b".repeat(64));
  const r = await checkService(info(), required());
  assert.deepEqual(failed(r), ["code"]);
  const out = refusal(r);
  assert.equal(out.refused, true);
  assert.equal(out.paid, false);
  assert.match(out.checklist, /REFUSED TO PAY/);
});

test("refuses when the manifest is unreachable or reports no hash", async () => {
  serveManifest(null);
  assert.deepEqual(failed(await checkService(info(), required())), ["code"]);
  globalThis.fetch = (async () => { throw new Error("offline"); }) as typeof fetch;
  assert.deepEqual(failed(await checkService(info(), required())), ["code"]);
});

test("refuses a higher price, another payee, and a name that is not on ENS", async () => {
  serveManifest(CODE);
  assert.deepEqual(failed(await checkService(info(), required({ amount: "2000000" }))), ["terms"]);
  assert.deepEqual(failed(await checkService(info(), required({ payTo: OTHER }))), ["terms"]);
  const missing = info({ records: {}, address: null, price: null, payment: null });
  assert.ok(failed(await checkService(missing, required())).includes("name"));
});

test("USE_LOCAL_API=1 sends calls to API_URL, keeping the path", () => {
  assert.equal(endpoint(MANIFEST), MANIFEST);
  process.env.USE_LOCAL_API = "1";
  assert.match(endpoint(MANIFEST)!, /^http:\/\/localhost:\d+\/services\/gcms-profile$/);
  assert.equal(endpoint("not a url"), null);
});
