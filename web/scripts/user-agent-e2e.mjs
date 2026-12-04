// End-to-end check of personal buyer agents (USER_AGENTS=1) against a running copy of the app,
// with a throwaway user wallet that signs in like a browser (SIWE).
//
//   cd web
//   node scripts/user-agent-e2e.mjs STEP --file PATH [--base http://localhost:3000]
//
// Steps:
//   wallet               create the throwaway user key in PATH (mode 600); prints its address
//   signin               SIWE sign-in; the session cookie is kept in PATH
//   check LABEL          is LABEL.agents.<parent> free?
//   create LABEL [--limit 1.00]   POST /api/agents
//   me                   GET /api/agents/me and /api/agent-info
//   fund [--usdc 1] [--eth 0.0005] [--send]
//                        the house agent (AGENT_PRIVATE_KEY, from the environment) sends test USDC and ETH
//                        on Base Sepolia to the user's agent. Simulates unless --send.
//   run [--service gcms-profile.labagents.eth]   one paid run with the bundled synthetic sample
//   withdraw             POST /api/agents/me/withdraw
//
// Keys are never printed. PATH holds the throwaway key and the session cookie: keep it out of git.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, erc20Abi, formatEther, http, parseEther, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia, sepolia } from "viem/chains";
import { createSiweMessage } from "viem/siwe";

const [step, ...rest] = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : fallback;
};
const positional = rest.filter((a, i) => !a.startsWith("--") && !(rest[i - 1] ?? "").startsWith("--"));
const file = opt("--file");
if (!file) throw new Error("--file PATH is required");
const base = opt("--base", "http://localhost:3000").replace(/\/+$/, "");
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const state = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
const save = (s) => writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
const print = (v) => console.log(JSON.stringify(v, null, 2));

async function api(path, init = {}) {
  const s = state();
  const headers = { ...(init.headers ?? {}), ...(s.cookie ? { cookie: s.cookie } : {}) };
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, res };
}

switch (step) {
  case "wallet": {
    const s = state();
    s.key ??= generatePrivateKey();
    save(s);
    console.log(privateKeyToAccount(s.key).address);
    break;
  }
  case "signin": {
    const s = state();
    const account = privateKeyToAccount(s.key);
    const nonceRes = await fetch(`${base}/api/auth/nonce`);
    const nonceCookie = nonceRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const { nonce } = await nonceRes.json();
    const url = new URL(base);
    const message = createSiweMessage({
      address: account.address,
      chainId: sepolia.id,
      domain: url.host,
      nonce,
      uri: url.origin,
      version: "1",
      statement: "Sign in to Invoka.",
    });
    const signature = await account.signMessage({ message });
    const res = await fetch(`${base}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: nonceCookie },
      body: JSON.stringify({ message, signature }),
    });
    const session = res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("invoka_session="));
    if (!res.ok || !session) throw new Error(`sign-in failed: HTTP ${res.status} ${await res.text()}`);
    s.cookie = session;
    save(s);
    print(await res.json());
    break;
  }
  case "check": {
    print((await api(`/api/agents?label=${encodeURIComponent(positional[0] ?? "")}`)).body);
    break;
  }
  case "create": {
    const started = Date.now();
    const r = await api("/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: positional[0], maxPerRun: opt("--limit", "1.00") }),
    });
    print({ status: r.status, seconds: Math.round((Date.now() - started) / 1000), ...r.body });
    break;
  }
  case "me": {
    print({ me: (await api("/api/agents/me")).body, agentInfo: (await api("/api/agent-info")).body });
    break;
  }
  case "fund": {
    const raw = (process.env.AGENT_PRIVATE_KEY || "").trim();
    if (!raw) throw new Error("AGENT_PRIVATE_KEY (the house agent) is not set");
    const house = privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`);
    const me = (await api("/api/agents/me")).body;
    const to = me?.agent?.address;
    if (!to || !me.agent.ready) throw new Error("create the agent first");
    const usdc = parseUnits(opt("--usdc", "1"), 6);
    const eth = parseEther(opt("--eth", "0.0005"));
    const transport = http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 20_000 });
    const client = createPublicClient({ chain: baseSepolia, transport });
    const wallet = createWalletClient({ account: house, chain: baseSepolia, transport });
    const send = async (label, fn) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const hash = await fn();
          const receipt = await client.waitForTransactionReceipt({ hash, timeout: 90_000 });
          console.log(`${label}: ${receipt.status} https://sepolia.basescan.org/tx/${hash}`);
          return;
        } catch (err) {
          // The house agent's key is shared with other jobs: retry once on a nonce clash.
          if (attempt === 0 && /nonce/i.test(String(err?.message))) continue;
          throw err;
        }
      }
    };
    const { request } = await client.simulateContract({ account: house, address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, usdc] });
    console.log(`house agent ${house.address} → ${to}: ${opt("--usdc", "1")} USDC and ${formatEther(eth)} ETH (simulated ok)`);
    if (!rest.includes("--send")) {
      console.log("dry run only: add --send");
      break;
    }
    await send("USDC", () => wallet.writeContract(request));
    await send("ETH", () => wallet.sendTransaction({ to, value: eth }));
    break;
  }
  case "run": {
    const service = opt("--service", "gcms-profile.labagents.eth");
    const sample = new URL("../../api/app/fixtures/invoka-synthetic.mzML.gz", import.meta.url);
    const form = new FormData();
    form.append("files", new Blob([readFileSync(sample)]), "invoka-synthetic.mzML.gz");
    form.append("noise_threshold_percent", "2.5");
    const started = Date.now();
    const r = await api(`/api/run?name=${encodeURIComponent(service)}`, { method: "POST", body: form });
    const b = r.body;
    print({
      status: r.status,
      seconds: Math.round((Date.now() - started) / 1000),
      error: b?.error,
      agent: b?.agent,
      settlement: b?.settlement,
      report: b?.report?.id,
      steps: b?.steps,
    });
    break;
  }
  case "withdraw": {
    print((await api("/api/agents/me/withdraw", { method: "POST" })).body);
    break;
  }
  default:
    console.log("steps: wallet | signin | check LABEL | create LABEL | me | fund [--send] | run | withdraw   (with --file PATH)");
}
