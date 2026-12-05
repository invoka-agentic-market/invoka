/**
 * Third-party services: <label>.market.<parent> (Sepolia, ENSv2).
 *
 *   market [--send]                  owner: create market.<parent> with its own subname registry and its
 *                                    own resolver. The server's registrar wallet gets ROLE_REGISTRAR on that
 *                                    registry and may set ONE record on that resolver: the roster
 *                                    xyz.invoka.services of market.<parent>. The parent also gets
 *                                    xyz.invoka.market = market.<parent>, so agents find the market from it.
 *   list-service <label> --owner 0x… --endpoint https://… --price 0.05 --description "…"
 *                [--payee 0x…] [--mcp url] [--a2a url] [--code sha256] [--source url] [--send]
 *                                    registrar: list one seller's service, exactly like the web app
 *                                    (POST /api/market): the endpoint's unpaid 402 must match first
 *   delist-service <label> [--send]  registrar: take a label off the roster (the name stays the seller's)
 *
 * market.<parent> needs its OWN resolver: a Permissioned Resolver scopes a setter grant to a record key,
 * not to a name, so granting the registrar xyz.invoka.services on the parent's resolver would let it
 * rewrite the first-party roster. With one resolver per name, the grant reaches market.<parent> only.
 * Each listed name also gets its own resolver, where the seller's wallet holds every role and the
 * registrar none (same pattern as agents.<parent>, see user-agents.ts).
 */
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAddress,
  keccak256,
  namehash,
  parseEther,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  ALL_ROLES,
  ROLE_REGISTRAR,
  ROLE_SET_RESOLVER,
  ROLE_SET_RESOLVER_ADMIN,
  ROLE_SET_TEXT,
  ROLE_SET_TEXT_ADMIN,
  ethRegistryAbi,
  permissionedResolverAbi,
  userRegistryAbi,
  verifiableFactoryAbi,
} from "./abis.js";
import { CODE_KEY, PAYMENT_KEY, PRICE_KEY, RECORD_PREFIX, SEPOLIA_V2, SERVICE_KEY, SERVICES_KEY, publicClient, registrarWalletClient, walletClient } from "./config.js";
import { BASE_SEPOLIA, USDC_BASE_SEPOLIA, paymentPreference, type Fleet } from "./agents.js";
import { dryRun, loadDeployment, saveDeployment, send, type Plan, type Read, type Signers, type Step } from "./plan.js";
import { decode, type PaymentRequired } from "./x402.js";
import { PAYMENT_PREFERENCE_KEY, dnsEncode, evmCoinType, predictProxyAddress, readProfile, userRegistrySalt } from "./v2.js";

export const MARKET_LABEL = (process.env.MARKET_LABEL || "market").toLowerCase();
export const MARKET_POINTER_KEY = `${RECORD_PREFIX}.market`;
export const SELLER_KIND_KEY = `${RECORD_PREFIX}.seller`;
export const SOURCE_KEY = `${RECORD_PREFIX}.source`;
const MARKET_DESCRIPTION =
  "Third-party services. Each name belongs to its seller's wallet and is paid per call with x402; the roster is xyz.invoka.services.";
const USER_NAME_ROLES = ROLE_SET_RESOLVER | ROLE_SET_RESOLVER_ADMIN;
const REGISTRAR_FUNDING = parseEther("0.003");
const factory = getAddress(SEPOLIA_V2.verifiableFactory);
const BASE_COIN = evmCoinType(BASE_SEPOLIA);
const PAYMENT = {
  protocol: "x402",
  network: `eip155:${BASE_SEPOLIA}`,
  chain: BASE_SEPOLIA,
  token: USDC_BASE_SEPOLIA,
  symbol: "USDC",
  decimals: 6,
};

const isDeployed = async (a: Address) => ((await publicClient.getCode({ address: a })) ?? "0x").length > 2;
const addrOrEmpty = (a: string) => (a === zeroAddress ? "" : getAddress(a));
const setText = (name: string, key: string, value: string): Hex =>
  encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] });

// ---------------------------------------------------------------- the namespace

interface Market {
  name: string;
  parentRegistry: Address;
  registry: Address;
  registrySalt: bigint;
  resolver: Address;
  resolverSalt: bigint;
}

export function marketResolverSalt(name: string): bigint {
  return BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [keccak256(stringToHex("InvokaMarketResolver")), namehash(name)])));
}

async function market(f: Fleet): Promise<Market> {
  const parentRegistry = await publicClient.readContract({ address: getAddress(SEPOLIA_V2.ethRegistry), abi: ethRegistryAbi, functionName: "getSubregistry", args: [f.label] });
  if (parentRegistry === zeroAddress) throw new Error(`${f.parent} has no subname registry yet: run subnames first.`);
  const name = `${MARKET_LABEL}.${f.parent}`;
  const registrySalt = userRegistrySalt(name);
  const resolverSalt = marketResolverSalt(name);
  // Once registered, the registry and resolver are the ones on chain.
  const [registered, resolverOnChain] = await Promise.all([
    publicClient.readContract({ address: parentRegistry, abi: userRegistryAbi, functionName: "getSubregistry", args: [MARKET_LABEL] }),
    publicClient.readContract({ address: parentRegistry, abi: userRegistryAbi, functionName: "getResolver", args: [MARKET_LABEL] }),
  ]);
  return {
    name,
    parentRegistry: getAddress(parentRegistry),
    registry: registered !== zeroAddress ? getAddress(registered) : await predictProxyAddress(f.owner, registrySalt),
    registrySalt,
    resolver: resolverOnChain !== zeroAddress ? getAddress(resolverOnChain) : await predictProxyAddress(f.owner, resolverSalt),
    resolverSalt,
  };
}

function view(name: string, label: string, to: Address, data: Hex, decodeResult: (d: Hex) => string): Read {
  return { name, label, to, data, decode: decodeResult };
}

function rootRoles(name: string, contract: Address, who: string, account: Address, abi: "registry" | "resolver"): Read {
  const a = abi === "registry" ? userRegistryAbi : permissionedResolverAbi;
  return view(name, `root roles of ${who}`, contract, encodeFunctionData({ abi: a, functionName: "roles", args: [0n, account] }), (d) =>
    `0x${(decodeFunctionResult({ abi: a, functionName: "roles", data: d }) as bigint).toString(16)}`,
  );
}

function marketReads(f: Fleet, m: Market, registrar: Address): Read[] {
  const servicesResource = BigInt(keccak256(stringToHex(SERVICES_KEY)));
  return [
    { name: f.parent, read: { kind: "text", key: SERVICES_KEY } },
    { name: f.parent, read: { kind: "text", key: MARKET_POINTER_KEY } },
    { name: m.name, read: { kind: "text", key: "description" } },
    { name: m.name, read: { kind: "text", key: SERVICES_KEY } },
    view(m.name, "owner", m.parentRegistry, encodeFunctionData({ abi: userRegistryAbi, functionName: "findOwner", args: [MARKET_LABEL] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "findOwner", data: d }))),
    view(m.name, "subregistry", m.parentRegistry, encodeFunctionData({ abi: userRegistryAbi, functionName: "getSubregistry", args: [MARKET_LABEL] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "getSubregistry", data: d }))),
    view(m.name, "resolver", m.parentRegistry, encodeFunctionData({ abi: userRegistryAbi, functionName: "getResolver", args: [MARKET_LABEL] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "getResolver", data: d }))),
    rootRoles(m.name, m.registry, "registrar", registrar, "registry"),
    rootRoles(m.name, m.resolver, "registrar on its resolver", registrar, "resolver"),
    rootRoles(m.name, m.resolver, "factory on its resolver", factory, "resolver"),
    rootRoles(f.parent, m.parentRegistry, "registrar", registrar, "registry"),
    rootRoles(f.parent, f.resolver, "registrar on its resolver", registrar, "resolver"),
    view(m.name, `registrar's ${SERVICES_KEY} roles`, m.resolver, encodeFunctionData({ abi: permissionedResolverAbi, functionName: "roles", args: [servicesResource, registrar] }), (d) =>
      `0x${decodeFunctionResult({ abi: permissionedResolverAbi, functionName: "roles", data: d }).toString(16)}`),
  ];
}

export async function marketNamespace(f: Fleet, opts: { send: boolean }): Promise<void> {
  const m = await market(f);
  const registrar = registrarWalletClient().account.address;
  const steps: Step[] = [];
  const registryDeployed = await isDeployed(m.registry);
  if (!registryDeployed) {
    steps.push({
      title: `deploy ${m.name}'s subname registry ${m.registry} (${f.owner} gets all roles, the registrar ${registrar} only ROLE_REGISTRAR)`,
      signer: "owner",
      to: factory,
      data: encodeFunctionData({
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [
          getAddress(SEPOLIA_V2.userRegistryImpl),
          m.registrySalt,
          encodeFunctionData({ abi: userRegistryAbi, functionName: "initialize", args: [[{ account: f.owner, roleBitmap: ALL_ROLES }, { account: registrar, roleBitmap: ROLE_REGISTRAR }]] }),
        ],
      }),
    });
  } else if (!(await publicClient.readContract({ address: m.registry, abi: userRegistryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, registrar] }))) {
    steps.push({
      title: `let the registrar ${registrar} register names in ${m.name} (ROLE_REGISTRAR only)`,
      signer: "owner",
      to: m.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "grantRootRoles", args: [ROLE_REGISTRAR, registrar] }),
    });
  }
  if (!(await isDeployed(m.resolver))) {
    const url = (await readProfile(f.parent, { kind: "text", key: "url" })) || "";
    const n = dnsEncode(m.name);
    const text = (key: string, value: string) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [n, key, value] });
    steps.push({
      title: `deploy ${m.name}'s own resolver ${m.resolver} (owner ${f.owner}; the registrar may set only ${SERVICES_KEY})`,
      signer: "owner",
      to: factory,
      data: encodeFunctionData({
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [
          getAddress(SEPOLIA_V2.permissionedResolverImpl),
          m.resolverSalt,
          encodeFunctionData({
            abi: permissionedResolverAbi,
            functionName: "initialize",
            args: [
              [{ account: f.owner, roleBitmap: ALL_ROLES }, { account: factory, roleBitmap: ROLE_SET_TEXT_ADMIN }],
              [
                text("description", MARKET_DESCRIPTION),
                ...(url ? [text("url", url.replace(/\/+$/, "") + "/market")] : []),
                encodeFunctionData({
                  abi: permissionedResolverAbi,
                  functionName: "grantSetterRoles",
                  args: [encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: ["0x", SERVICES_KEY, ""] }), registrar],
                }),
                encodeFunctionData({ abi: permissionedResolverAbi, functionName: "revokeRootRoles", args: [ROLE_SET_TEXT_ADMIN, factory] }),
              ],
            ],
          }),
        ],
      }),
    });
  }
  const owner = await publicClient.readContract({ address: m.parentRegistry, abi: userRegistryAbi, functionName: "findOwner", args: [MARKET_LABEL] });
  if (owner === zeroAddress) {
    steps.push({
      title: `register ${m.name}: owner ${f.owner}, subregistry ${m.registry}, resolver ${m.resolver}, expires with ${f.parent}`,
      signer: "owner",
      to: m.parentRegistry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [MARKET_LABEL, f.owner, m.registry, m.resolver, 0n, f.expiry] }),
    });
  }
  const parentSet = registryDeployed && (await publicClient.readContract({ address: m.registry, abi: userRegistryAbi, functionName: "getParent" }))[1] === MARKET_LABEL;
  if (!parentSet) {
    steps.push({
      title: `set ${m.registry}'s parent to ${m.name}`,
      signer: "owner",
      to: m.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "setParent", args: [m.parentRegistry, MARKET_LABEL] }),
    });
  }
  if ((await readProfile(f.parent, { kind: "text", key: MARKET_POINTER_KEY })) !== m.name) {
    steps.push({ title: `point ${f.parent} at the market: ${MARKET_POINTER_KEY} = ${m.name}`, signer: "owner", to: f.resolver, data: setText(f.parent, MARKET_POINTER_KEY, m.name) });
  }
  const balance = await publicClient.getBalance({ address: registrar });
  if (balance < REGISTRAR_FUNDING / 3n) {
    steps.push({ title: `send ${formatEther(REGISTRAR_FUNDING)} SepoliaETH to the registrar for gas`, signer: "owner", to: registrar, data: "0x", value: REGISTRAR_FUNDING });
  }
  // What the registrar may and may not do once this is set up (simulated only).
  steps.push(
    { title: `registrar sets ${m.name}'s roster`, signer: "registrar", to: m.resolver, data: setText(m.name, SERVICES_KEY, "probe"), probe: "ok" },
    { title: `registrar registers a probe name in ${m.name}`, signer: "registrar", to: m.registry, data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: ["registrar-probe", registrar, zeroAddress, zeroAddress, 0n, f.expiry] }), probe: "ok" },
    { title: `registrar changes ${m.name}'s description`, signer: "registrar", to: m.resolver, data: setText(m.name, "description", "x"), probe: "revert" },
    { title: `registrar rewrites ${f.parent}'s first-party roster`, signer: "registrar", to: f.resolver, data: setText(f.parent, SERVICES_KEY, "x"), probe: "revert" },
    {
      title: `registrar registers a name directly under ${f.parent}`,
      signer: "registrar",
      to: m.parentRegistry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: ["registrar-probe", registrar, zeroAddress, zeroAddress, 0n, f.expiry] }),
      probe: "revert",
    },
  );

  const plan: Plan = {
    title: `third-party services under ${m.name}`,
    steps,
    reads: marketReads(f, m, registrar),
    allowed: (c) => c.name === m.name || (c.name === f.parent && c.key === MARKET_POINTER_KEY),
    check: (v) => {
      const p: string[] = [];
      if (v.get(`${m.name} owner`) !== f.owner) p.push(`${m.name} is not owned by ${f.owner}`);
      if (v.get(`${m.name} subregistry`) !== m.registry) p.push(`${m.name} does not use ${m.registry}`);
      if (v.get(`${m.name} resolver`) !== m.resolver) p.push(`${m.name} does not use its own resolver`);
      if (v.get(`${m.name} root roles of registrar`) !== `0x${ROLE_REGISTRAR.toString(16)}`) p.push("the registrar must hold exactly ROLE_REGISTRAR on the market registry");
      for (const k of [`${m.name} root roles of registrar on its resolver`, `${m.name} root roles of factory on its resolver`, `${f.parent} root roles of registrar`, `${f.parent} root roles of registrar on its resolver`]) {
        if (v.get(k) !== "0x0") p.push(`unexpected role: ${k} = ${v.get(k)}`);
      }
      if (v.get(`${m.name} registrar's ${SERVICES_KEY} roles`) !== `0x${ROLE_SET_TEXT.toString(16)}`) p.push(`the registrar cannot set ${m.name}'s roster`);
      return p;
    },
  };
  await runPlan(f.parent, plan, { owner: f.owner, agent: f.agent, registrar }, opts, (d) => {
    d.market = { namespace: m.name, registry: m.registry, resolver: m.resolver, registrar, sellers: d.market?.sellers ?? {} };
  });
}

// ---------------------------------------------------------------- one listing (registrar)

export interface ListingArgs {
  owner: Address;
  payee?: Address;
  endpoint: string;
  price: string;
  description: string;
  mcp?: string;
  a2a?: string;
  code?: string;
  source?: string;
}

/** Same records as web/src/lib/market/listing.ts sellerRecords. */
function sellerRecords(name: string, marketName: string, a: ListingArgs & { price: string }): Record<string, string> {
  const context =
    `${a.description} Third-party service listed on ${marketName}. Call: POST JSON {"input": ...} to ${a.endpoint}. ` +
    `Price: ${a.price} USDC per call, paid with x402 (network ${PAYMENT.network}) to this ENS name's address: ` +
    "read the PAYMENT-REQUIRED header of the 402 reply, retry with PAYMENT-SIGNATURE." +
    (a.code ? " The code hash is declared by the seller, not verified by Invoka." : "");
  return {
    description: a.description,
    url: a.source || a.endpoint,
    "agent-context": context,
    "agent-endpoint[web]": a.endpoint,
    ...(a.mcp ? { "agent-endpoint[mcp]": a.mcp } : {}),
    ...(a.a2a ? { "agent-endpoint[a2a]": a.a2a } : {}),
    [SERVICE_KEY]: JSON.stringify({ v: 1, input: "json", files: "0", run: a.endpoint, name }),
    ...(a.code ? { [CODE_KEY]: a.code } : {}),
    ...(a.source ? { [SOURCE_KEY]: a.source } : {}),
    [PRICE_KEY]: `${a.price} ${PAYMENT.symbol}`,
    [PAYMENT_KEY]: JSON.stringify(PAYMENT),
    [SELLER_KIND_KEY]: "third-party",
  };
}

/** Same salt as web/src/lib/market/ens.ts sellerResolverSalt. */
function sellerResolverSalt(name: string, owner: Address, records: Record<string, string>): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }, { type: "bytes32" }],
        [keccak256(stringToHex("InvokaSellerResolver")), namehash(name), owner, keccak256(stringToHex(JSON.stringify(records)))],
      ),
    ),
  );
}

function priceUnits(price: string): bigint | null {
  const m = /^\s*([0-9]+)(?:\.([0-9]{1,6}))?\s*$/.exec(price);
  return m ? BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0") : null;
}
const fmt = (u: bigint) => `${u / 1_000_000n}.${(u % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0")}`;

/** The endpoint's unpaid 402 must ask for exactly this price, payee, network and token. */
async function check402(endpoint: string, payee: Address, units: bigint): Promise<string[]> {
  const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "" }), redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (res.status !== 402) return [`an unpaid POST answered ${res.status}, not 402`];
  const required = decode<PaymentRequired>(res.headers.get("PAYMENT-REQUIRED"));
  if (!required || required.x402Version !== 2) return ["no x402 v2 PAYMENT-REQUIRED header"];
  const ok = required.accepts.some((o) =>
    o.scheme === "exact" && o.network === PAYMENT.network && o.asset.toLowerCase() === PAYMENT.token.toLowerCase()
    && o.payTo.toLowerCase() === payee.toLowerCase() && o.amount === units.toString());
  return ok ? [] : [`no payment option asks for exactly ${fmt(units)} USDC to ${payee} on ${PAYMENT.network}: ${JSON.stringify(required.accepts)}`];
}

export async function listService(f: Fleet, label: string, a: ListingArgs & { send: boolean }): Promise<void> {
  if (!/^[a-z0-9-]{3,32}$/.test(label) || label.startsWith("-") || label.endsWith("-") || label.includes("--")) throw new Error("Label: 3 to 32 of a-z, 0-9 and single hyphens.");
  if (!/^https:\/\//.test(a.endpoint) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(a.endpoint)) throw new Error("--endpoint must be an https URL.");
  const units = priceUnits(a.price);
  if (!units || units < 10_000n || units > 5_000_000n) throw new Error("--price must be between 0.01 and 5.00 USDC.");
  if (a.description.trim().length < 10) throw new Error("--description needs at least 10 characters.");
  if (a.code && !/^[0-9a-f]{64}$/i.test(a.code.replace(/^0x/, ""))) throw new Error("--code must be a SHA-256 in hex.");
  const seller = getAddress(a.owner);
  const payee = getAddress(a.payee ?? a.owner);
  const price = fmt(units);
  const problems = await check402(a.endpoint, payee, units);
  if (problems.length) throw new Error(`The endpoint does not match the listing: ${problems.join("; ")}`);
  console.log(`  ✓ ${a.endpoint} answers 402 for ${price} USDC to ${payee}`);

  const m = await market(f);
  if (!(await isDeployed(m.registry)) || !(await isDeployed(m.resolver))) throw new Error(`Run market --send first: ${m.name} is not set up.`);
  const registrar = registrarWalletClient().account.address;
  const name = `${label}.${m.name}`;
  const records = sellerRecords(name, m.name, { ...a, code: a.code?.replace(/^0x/, "").toLowerCase(), price });
  const owner = await publicClient.readContract({ address: m.registry, abi: userRegistryAbi, functionName: "findOwner", args: [label] });
  if (owner !== zeroAddress && getAddress(owner) !== seller) throw new Error(`${name} is taken by ${owner}.`);
  const resolver = owner === zeroAddress
    ? await predictProxyAddress(registrar, sellerResolverSalt(name, seller, records))
    : getAddress(await publicClient.readContract({ address: m.registry, abi: userRegistryAbi, functionName: "getResolver", args: [label] }));
  const n = dnsEncode(name);
  const steps: Step[] = [];
  if (owner === zeroAddress) {
    if (!(await isDeployed(resolver))) {
      const calls: Hex[] = [
        encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [n, 60n, payee] }),
        encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setAddress", args: [n, BASE_COIN, payee] }),
        encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [n, PAYMENT_PREFERENCE_KEY, paymentPreference()] }),
        ...Object.entries(records).map(([k, v]) => setText(name, k, v)),
        encodeFunctionData({ abi: permissionedResolverAbi, functionName: "revokeRootRoles", args: [ROLE_SET_TEXT_ADMIN, factory] }),
      ];
      steps.push({
        title: `deploy ${name}'s own resolver ${resolver} (the seller ${seller} holds every role; records set)`,
        signer: "registrar",
        to: factory,
        data: encodeFunctionData({
          abi: verifiableFactoryAbi,
          functionName: "deployProxy",
          args: [
            getAddress(SEPOLIA_V2.permissionedResolverImpl),
            sellerResolverSalt(name, seller, records),
            encodeFunctionData({ abi: permissionedResolverAbi, functionName: "initialize", args: [[{ account: seller, roleBitmap: ALL_ROLES }, { account: factory, roleBitmap: ROLE_SET_TEXT_ADMIN }], calls] }),
          ],
        }),
      });
    }
    steps.push({
      title: `register ${name}: owner ${seller} (may change its resolver), resolver ${resolver}`,
      signer: "registrar",
      to: m.registry,
      data: encodeFunctionData({ abi: userRegistryAbi, functionName: "register", args: [label, seller, zeroAddress, resolver, USER_NAME_ROLES, f.expiry] }),
    });
  } else {
    console.log(`  ${name} is already the seller's: its records are theirs to change; only the roster is updated.`);
  }
  const roster = (await readProfile(m.name, { kind: "text", key: SERVICES_KEY })) || "";
  const labels = roster.split(",").map((l) => l.trim()).filter(Boolean);
  if (!labels.includes(label)) {
    steps.push({ title: `add ${label} to ${m.name}'s ${SERVICES_KEY}`, signer: "registrar", to: m.resolver, data: setText(m.name, SERVICES_KEY, [...labels, label].join(",")) });
  }
  steps.push(
    { title: `registrar changes ${name}'s price`, signer: "registrar", to: resolver, data: setText(name, PRICE_KEY, "0.01 USDC"), probe: "revert" },
    { title: `a stranger changes ${name}'s price`, signer: "stranger", to: resolver, data: setText(name, PRICE_KEY, "0.01 USDC"), probe: "revert" },
    { title: `the seller changes ${name}'s price`, signer: "user", to: resolver, data: setText(name, PRICE_KEY, `${price} USDC`), probe: "ok" },
  );
  const reads: Read[] = [
    { name: m.name, read: { kind: "text", key: SERVICES_KEY } },
    ...Object.keys(records).map((key): Read => ({ name, read: { kind: "text", key } })),
    { name, read: { kind: "addr", coinType: 60n } },
    { name, read: { kind: "addr", coinType: BASE_COIN } },
    view(name, "owner", m.registry, encodeFunctionData({ abi: userRegistryAbi, functionName: "findOwner", args: [label] }), (d) =>
      addrOrEmpty(decodeFunctionResult({ abi: userRegistryAbi, functionName: "findOwner", data: d }))),
    rootRoles(name, resolver, "registrar", registrar, "resolver"),
    rootRoles(name, resolver, "seller", seller, "resolver"),
  ];
  const stranger = getAddress(`0x${keccak256(stringToHex("a stranger")).slice(26)}`);
  const plan: Plan = {
    title: `list ${name} for ${seller}`,
    steps,
    reads,
    allowed: (c) => c.name === name || c.name === m.name,
    check: (v) => {
      const p: string[] = [];
      if (v.get(`${name} owner`) !== seller) p.push(`${name} is not owned by ${seller}`);
      if (v.get(`${name} addr`) !== payee) p.push(`${name} does not resolve to the payee`);
      if (v.get(`${name} root roles of registrar`) !== "0x0") p.push("the registrar holds a role on the seller's resolver");
      if (v.get(`${name} root roles of seller`) !== `0x${ALL_ROLES.toString(16)}`) p.push("the seller does not hold every role on its resolver");
      return p;
    },
  };
  await runPlan(f.parent, plan, { owner: f.owner, agent: f.agent, registrar, user: seller, stranger }, a, (d) => {
    d.market ??= { namespace: m.name, registry: m.registry, resolver: m.resolver, registrar, sellers: {} };
    d.market.sellers[name] = { owner: seller, payee, resolver };
  });
}

export async function delistService(f: Fleet, label: string, opts: { send: boolean }): Promise<void> {
  const m = await market(f);
  const registrar = registrarWalletClient().account.address;
  const roster = (await readProfile(m.name, { kind: "text", key: SERVICES_KEY })) || "";
  const labels = roster.split(",").map((l) => l.trim()).filter(Boolean);
  if (!labels.includes(label)) {
    console.log(`  ${label} is not on ${m.name}'s roster.`);
    return;
  }
  const plan: Plan = {
    title: `delist ${label}.${m.name}`,
    steps: [{ title: `remove ${label} from ${m.name}'s ${SERVICES_KEY}`, signer: "registrar", to: m.resolver, data: setText(m.name, SERVICES_KEY, labels.filter((l) => l !== label).join(",")) }],
    reads: [{ name: m.name, read: { kind: "text", key: SERVICES_KEY } }],
    allowed: (c) => c.name === m.name,
  };
  await runPlan(f.parent, plan, { owner: f.owner, agent: f.agent, registrar }, opts, () => undefined);
}

async function runPlan(parent: string, plan: Plan, from: Signers, opts: { send: boolean }, onSent: (d: ReturnType<typeof loadDeployment>) => void) {
  const ok = await dryRun(plan, from);
  const txs = plan.steps.filter((s) => !s.probe);
  if (!opts.send || txs.length === 0) {
    console.log(!ok ? "  ✗ the dry run failed: fix this before sending" : txs.length ? "  dry run only: add --send to broadcast" : "  nothing to send: already done");
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!ok) throw new Error("The dry run failed, so nothing was sent.");
  const wallets = {
    owner: txs.some((s) => s.signer === "owner") ? walletClient() : undefined,
    registrar: txs.some((s) => s.signer === "registrar") ? registrarWalletClient() : undefined,
  };
  if (wallets.owner && wallets.owner.account.address !== from.owner) throw new Error(`PRIVATE_KEY is not the owner (${from.owner}).`);
  const deployment = loadDeployment(parent);
  const good = await send(plan, from, wallets, deployment, () => onSent(deployment));
  saveDeployment(deployment);
  if (!good) throw new Error("Stopped: the chain does not match the plan (see above).");
}
