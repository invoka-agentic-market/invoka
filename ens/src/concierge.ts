/**
 * The buyer agent ("concierge.<parent>") as its own service.
 *
 * It is the only process that holds AGENT_PRIVATE_KEY (in ens/.env). The web
 * app never sees the key: it asks this agent to run a service for a signed-in
 * user, and the agent pays the service itself with x402.
 *
 *   GET  /agent                      name, address, balance, cap, ENS check
 *   POST /run?name=<ens>             multipart files + goal/noise; header X-Invoka-User
 *
 * Every request needs `Authorization: Bearer <CONCIERGE_SECRET>`, so only the
 * web app's server can spend the agent's money. Listens on 127.0.0.1 by default.
 *
 *   pnpm concierge
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createPublicClient, formatUnits, http } from "viem";
import { baseSepolia } from "viem/chains";
import { defaultParent } from "./config.js";
import { describeService, readAddress } from "./discovery.js";
import { agentAddress, choosePayment, decode, maxPerRun, signPayment, type PaymentRequired } from "./x402.js";

const PORT = Number(process.env.CONCIERGE_PORT || 8020);
const HOST = process.env.CONCIERGE_HOST || "127.0.0.1";
const SECRET = (process.env.CONCIERGE_SECRET || "").trim();
const AGENT_NAME = `${process.env.AGENT_LABEL || "concierge"}.${defaultParent}`;
const USDC = (process.env.AGENT_PAYMENT_TOKEN || "0x036CbD53842c5426634e7929541eC2318f3dCF7e") as `0x${string}`;
const MAX_BODY = 200 * 1024 * 1024;

const base = createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL || undefined) });
const balanceAbi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

interface Step {
  title: string;
  detail: string;
  link?: string;
}

const explorerTx = (network: string | undefined, tx: string) =>
  network === "eip155:84532" ? `https://sepolia.basescan.org/tx/${tx}` : `https://basescan.org/tx/${tx}`;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage): boolean {
  const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(SECRET);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function agentInfo() {
  const [ensAddress, units] = await Promise.all([
    readAddress(AGENT_NAME),
    agentAddress
      ? base.readContract({ address: USDC, abi: balanceAbi, functionName: "balanceOf", args: [agentAddress] }).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    enabled: Boolean(agentAddress),
    name: AGENT_NAME,
    address: agentAddress,
    // True when the agent's ENS name points to the key it pays with.
    nameVerified: Boolean(ensAddress && agentAddress && ensAddress.toLowerCase() === agentAddress.toLowerCase()),
    balance: units === null ? null : formatUnits(units, 6),
    symbol: "USDC",
    network: "Base Sepolia",
    maxPerRun,
  };
}

/** Upload URL of a service, from the manifest its ENS records point to. */
async function uploadUrl(name: string, manifestUrl: string | null): Promise<string> {
  if (!manifestUrl) throw new Error(`${name} has no agent-endpoint[web] record.`);
  const res = await fetch(manifestUrl, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Could not read the manifest of ${name} (HTTP ${res.status}).`);
  const run = ((await res.json()) as { endpoints?: { run?: string } }).endpoints?.run;
  if (!run || !/^https?:\/\//.test(run)) throw new Error(`${name} has no upload endpoint.`);
  return run;
}

async function run(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const name = (url.searchParams.get("name") ?? "").toLowerCase();
  const user = String(req.headers["x-invoka-user"] ?? "").toLowerCase();
  if (!name.endsWith(`.${defaultParent}`)) return send(res, 400, { error: `Only services under ${defaultParent}.` });
  if (!/^0x[0-9a-f]{40}$/.test(user)) return send(res, 400, { error: "Missing signed-in user." });
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return send(res, 413, { error: "Files too large." });

  const steps: Step[] = [];
  try {
    // 1. Find the service on ENS.
    const info = await describeService(name);
    const runUrl = await uploadUrl(name, info.records["agent-endpoint[web]"]);
    steps.push({ title: "Found on ENS", detail: `${name} → ${runUrl}` });

    const form = await new Request("http://local/", {
      method: "POST",
      headers: { "content-type": String(req.headers["content-type"] ?? "") },
      body: Readable.toWeb(req) as ReadableStream,
      duplex: "half",
    } as RequestInit).formData();
    form.set("user", user);

    // 2. Ask without paying (no files sent yet).
    const probe = await fetch(runUrl, { method: "POST", body: new FormData() });
    let paymentHeader: string | null = null;
    if (probe.status === 402) {
      const required = decode<PaymentRequired>(probe.headers.get("PAYMENT-REQUIRED"));
      if (!required) throw new Error("The service answered 402 without a valid PAYMENT-REQUIRED header.");
      steps.push({ title: "Service asked to be paid (HTTP 402)", detail: required.resource?.description ?? name });
      // 3. Check against ENS and the cap, then sign.
      const option = choosePayment(required, { address: info.address, price: info.price, ...info.payment }, name);
      steps.push({
        title: "Checked against ENS",
        detail: `pay ${info.price} to ${name} (${option.payTo.slice(0, 8)}…) on ${option.network}; within the ${maxPerRun} USDC cap`,
      });
      paymentHeader = await signPayment(required, option);
      steps.push({ title: `${AGENT_NAME} signed the payment`, detail: "EIP-3009 authorization; no gas" });
    } else if (probe.status >= 500) {
      throw new Error(`The service is unavailable (HTTP ${probe.status}).`);
    }

    // 4. Run with the payment.
    const upstream = await fetch(runUrl, {
      method: "POST",
      body: form,
      headers: paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {},
    });
    const text = await upstream.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text || "Unexpected non-JSON response." };
    }
    if (!upstream.ok) return send(res, upstream.status, { ...payload, steps });

    // 5. Settlement proof.
    const settlement = decode<{ transaction?: string; network?: string }>(upstream.headers.get("PAYMENT-RESPONSE"));
    if (settlement?.transaction) {
      steps.push({
        title: "Payment settled on chain",
        detail: `${settlement.transaction.slice(0, 10)}… on ${settlement.network}`,
        link: explorerTx(settlement.network, settlement.transaction),
      });
    }
    send(res, 200, { ...payload, settlement, agent: { name: AGENT_NAME, address: agentAddress }, steps });
  } catch (err) {
    send(res, 502, { error: err instanceof Error ? err.message : String(err), steps });
  }
}

if (!SECRET) {
  console.error("Set CONCIERGE_SECRET in ens/.env (the web app sends the same value).");
  process.exit(1);
}
if (!agentAddress) console.warn("AGENT_PRIVATE_KEY is not set: the agent can run free services only.");

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://local");
  if (!authorized(req)) return send(res, 401, { error: "Unauthorized." });
  if (req.method === "GET" && url.pathname === "/agent") {
    agentInfo().then((info) => send(res, 200, info), (err) => send(res, 502, { error: String(err) }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/run") {
    void run(req, res, url);
    return;
  }
  send(res, 404, { error: "Not found." });
}).listen(PORT, HOST, () => {
  console.log(`${AGENT_NAME} (${agentAddress ?? "no key"}) listening on http://${HOST}:${PORT}`);
});
