// Unit tests for third-party listings (no network, no chain):
//   cd web && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test scripts/market.test.mjs
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { getAddress } from "viem";

register("./ts-paths.mjs", import.meta.url);
process.env.MARKET_MAX_PRICE = "5.00";

const L = await import("../src/lib/market/listing.ts");

const WALLET = "0x00000000000000000000000000000000000000aa";
const PAYEE = "0x00000000000000000000000000000000000000Bb";
const base = {
  label: "ens-profile",
  description: "Look up an ENS name and its records.",
  price: "0.05",
  endpoint: "https://seller.example.com/api/run",
};

test("labels: 3-32 of a-z, 0-9 and single hyphens; first-party look-alikes refused", () => {
  for (const ok of ["abc", "ens-profile", "tx-2", "a".repeat(32)]) assert.equal(L.labelProblem(ok), null, ok);
  for (const bad of ["ab", "a".repeat(33), "Ens", "-x1", "x1-", "a--b", "a.b", "market", "concierge", "gcms-x", "ld50-fit", "explain-tx", "invoka-pro", 7]) {
    assert.notEqual(L.labelProblem(bad), null, String(bad));
  }
});

test("prices: plain decimals, at most 6 places, within bounds", () => {
  assert.equal(L.priceUnits("0.05"), 50000n);
  assert.equal(L.priceUnits("1"), 1000000n);
  assert.equal(L.priceUnits("0.1234567"), null);
  assert.equal(L.priceUnits("1e3"), null);
  assert.equal(L.formatPrice(500000n), "0.50");
  assert.equal(L.formatPrice(125000n), "0.125");
  assert.equal(L.formatPrice(5000000n), "5.00");
  assert.equal(L.validateListing({ ...base, price: "0.001" }, WALLET).problems?.price !== undefined, true);
  assert.equal(L.validateListing({ ...base, price: "5.01" }, WALLET).problems?.price !== undefined, true);
  assert.equal(L.validateListing({ ...base, price: "5" }, WALLET).listing?.price, "5.00");
});

test("a good listing is normalized; the payee defaults to the wallet", () => {
  const { listing, problems } = L.validateListing({ ...base, label: " ENS-Profile ", code: "0x" + "AB".repeat(32) }, WALLET);
  assert.equal(problems, null);
  assert.equal(listing.label, "ens-profile");
  assert.equal(listing.payee, getAddress(WALLET));
  assert.equal(listing.priceUnits, "50000");
  assert.equal(listing.code, "ab".repeat(32));
  assert.equal(L.validateListing({ ...base, payee: PAYEE.toLowerCase() }, WALLET).listing.payee, getAddress(PAYEE));
});

test("bad fields are reported per field", () => {
  const { problems } = L.validateListing(
    { label: "x", description: "short", price: "free", payee: "nope", endpoint: "ftp://x", code: "1234", source: "javascript:alert(1)" },
    WALLET,
  );
  for (const key of ["label", "description", "price", "payee", "endpoint", "code", "source"]) assert.ok(problems[key], key);
});

test("endpoints: https on a public host only (localhost only when allowed)", () => {
  assert.equal(L.urlProblem("https://seller.example.com/x", "u"), null);
  for (const bad of [
    "http://seller.example.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://10.0.0.5/x", "https://192.168.1.1/x",
    "https://169.254.169.254/latest", "https://[::1]/x", "https://user:pw@seller.example.com/", "https://seller.example.com/#a", "https://db.internal/x",
  ]) {
    assert.notEqual(L.urlProblem(bad, "u"), null, bad);
  }
  assert.equal(L.urlProblem("http://localhost:3000/api/examples/ens-profile", "u", true), null);
  assert.notEqual(L.urlProblem("http://localhost:3000/x", "u", false), null);
});

test("private IPs", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    assert.equal(L.isPrivateIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.equal(L.isPrivateIp(ip), false, ip);
});

test("the 402 must ask for exactly the listing's price, payee, network and token", () => {
  const listing = L.validateListing({ ...base, payee: PAYEE }, WALLET).listing;
  const good = { scheme: "exact", network: "eip155:84532", amount: "50000", asset: L.PAYMENT.token.toLowerCase(), payTo: PAYEE.toLowerCase(), maxTimeoutSeconds: 300 };
  assert.deepEqual(L.paymentProblems({ x402Version: 2, accepts: [good] }, listing), []);
  // One matching option among others is enough.
  assert.deepEqual(L.paymentProblems({ x402Version: 2, accepts: [{ ...good, network: "eip155:1" }, good] }, listing), []);
  const cases = [
    [{ ...good, amount: "60000" }, /amount is 0.06 USDC/],
    [{ ...good, payTo: WALLET }, /payTo/],
    [{ ...good, network: "eip155:8453" }, /network/],
    [{ ...good, asset: "0x0000000000000000000000000000000000000001" }, /asset/],
    [{ ...good, scheme: "upto" }, /scheme/],
  ];
  for (const [option, pattern] of cases) {
    const p = L.paymentProblems({ x402Version: 2, accepts: [option] }, listing);
    assert.equal(p.length, 1);
    assert.match(p[0], pattern);
  }
  assert.match(L.paymentProblems({ x402Version: 1, accepts: [good] }, listing)[0], /version/);
  assert.match(L.paymentProblems(null, listing)[0], /PAYMENT-REQUIRED/);
  assert.match(L.paymentProblems({ x402Version: 2, accepts: [] }, listing)[0], /no payment options/);
});

test("records: the first-party schema plus seller kind; optional keys only when given", () => {
  const listing = L.validateListing({ ...base, source: "https://github.com/x/y" }, WALLET).listing;
  const r = L.sellerRecords(listing, "market.invoka.eth");
  assert.equal(r["xyz.invoka.price"], "0.05 USDC");
  assert.deepEqual(JSON.parse(r["xyz.invoka.payment"]), { ...L.PAYMENT });
  assert.equal(JSON.parse(r["xyz.invoka.service"]).run, base.endpoint);
  assert.equal(JSON.parse(r["xyz.invoka.service"]).name, "ens-profile.market.invoka.eth");
  assert.equal(r["xyz.invoka.seller"], "third-party");
  assert.equal(r["xyz.invoka.source"], "https://github.com/x/y");
  assert.equal(r.url, "https://github.com/x/y");
  assert.ok(!("xyz.invoka.code" in r));
  assert.ok(!("agent-endpoint[mcp]" in r));
  assert.equal(L.runEndpoint(r["xyz.invoka.service"]), base.endpoint);
  assert.equal(L.runEndpoint("not json"), null);
  assert.equal(L.runEndpoint(JSON.stringify({ run: "javascript:alert(1)" })), null);
});

test("roster: a deduplicated comma list of valid labels", () => {
  assert.deepEqual(L.parseRoster(" a-b , ens-profile,ens-profile,,BAD..,market "), ["a-b", "ens-profile"]);
  assert.equal(L.addToRoster("abc,def", "ghi"), "abc,def,ghi");
  assert.equal(L.addToRoster("abc,def", "abc"), "def,abc");
  assert.equal(L.addToRoster(null, "abc"), "abc");
  assert.equal(L.removeFromRoster("abc,def", "abc"), "def");
  assert.equal(L.removeFromRoster("abc", "abc"), "");
});
