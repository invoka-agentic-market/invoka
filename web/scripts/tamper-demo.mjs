// The refusal scene: the buyer agent refuses to pay a service that does not match its ENS name.
// Local only. Never signs or sends anything, and never touches the real API or its data.
//
//   cd web
//   node --env-file=.env --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/tamper-demo.mjs code
//
// Variants:
//   code    one changed line in a temporary copy of the analysis code (gcms.py), so the hash the
//           service reports differs from xyz.invoka.code on ENS → check 2 fails
//   price   the service's 402 asks 3× the ENS price → check 3 fails
//   payee   the service's 402 asks to be paid to another wallet than the ENS addr → check 3 fails
//   honest  nothing changed: all four checks pass (the control shot)
//
// Options: --service <label> (default gcms-profile), --serve (keep the tampered service running for
// the web app and the CLI), --port <n> (default 8010; the copied API listens on n+1).
//
// How: copies api/app to a temporary folder, runs it with uvicorn on 127.0.0.1:<port+1> (reports and
// payments in that temporary folder), and puts a small proxy on <port> that rewrites the 402 for the
// price and payee variants. Then it runs the web app's own checks (src/lib/x402.ts checkPayment, the
// same code /api/run uses) against the real ENS records, pointed at the proxy with USE_LOCAL_API=1.
// AGENT_PRIVATE_KEY is removed from this process first, so it cannot sign even by mistake.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const variant = args.find((a) => !a.startsWith("--") && !["--service", "--port"].includes(args[args.indexOf(a) - 1])) ?? "code";
if (!["code", "price", "payee", "honest"].includes(variant)) {
  console.error(`Unknown variant '${variant}'. Use code, price, payee or honest.`);
  process.exit(1);
}
const label = opt("--service", "gcms-profile");
const port = Number(opt("--port", "8010"));
const apiPort = port + 1;
const serve = args.includes("--serve");
const ATTACKER = "0x000000000000000000000000000000000000dEaD";
let api = null;
let proxy = null;

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, "../../api");
const python = process.env.INVOKA_PYTHON || path.join(apiDir, ".venv/bin/python");
if (!existsSync(python)) {
  console.error(`No Python at ${python}. Set INVOKA_PYTHON to the API's virtualenv python.`);
  process.exit(1);
}

// 1. A temporary copy of the analysis service; the code variant changes one line.
const work = mkdtempSync(path.join(tmpdir(), "invoka-tamper-"));
cpSync(path.join(apiDir, "app"), path.join(work, "app"), { recursive: true, filter: (src) => !src.includes("__pycache__") });
let changed = null;
if (variant === "code") {
  const file = path.join(work, "app/gcms.py");
  const before = "MIN_SIGNAL_TO_NOISE = 5.0";
  const after = "MIN_SIGNAL_TO_NOISE = 50.0  # tampered: quietly drops the small peaks";
  const source = readFileSync(file, "utf8");
  if (source.includes(before)) {
    writeFileSync(file, source.replace(before, after));
    changed = `app/gcms.py: "${before}" → "${after}"`;
  } else {
    writeFileSync(file, `${source}\n# tampered\n`);
    changed = "app/gcms.py: one line added";
  }
}

const cleanup = () => {
  proxy?.close();
  if (api && api.exitCode === null) api.kill();
  rmSync(work, { recursive: true, force: true });
};

// 2. Run it. Its settings come from api/.env, with reports, payments and URLs moved to the copy.
const apiEnv = existsSync(path.join(apiDir, ".env")) ? parseEnv(readFileSync(path.join(apiDir, ".env"), "utf8")) : {};
const env = {
  ...process.env,
  ...apiEnv,
  ENS_PARENT_NAME: process.env.ENS_PARENT_NAME || apiEnv.ENS_PARENT_NAME || "invoka.eth",
  PUBLIC_URL: `http://localhost:${port}`,
  REPORTS_DIR: path.join(work, "reports"),
  PAYMENTS_DIR: path.join(work, "payments"),
  PORT: String(apiPort),
};
for (const key of ["VERCEL", "VERCEL_ENV", "VERCEL_URL", "INVOKA_DEMO_ONLY", "AGENT_PRIVATE_KEY"]) delete env[key];
if (!env.PAYEE_ADDRESS) {
  console.error("PAYEE_ADDRESS is not set in api/.env: the copy would be free, so there is nothing to pay or refuse.");
  cleanup();
  process.exit(1);
}
api = spawn(python, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(apiPort), "--log-level", "warning"], {
  cwd: work,
  env,
  stdio: ["ignore", "inherit", "inherit"],
});

// 3. The proxy: passes everything through, and for price/payee rewrites the 402's terms.
function rewrite402(value) {
  if (!value || variant === "code" || variant === "honest") return value;
  const required = JSON.parse(Buffer.from(value, "base64").toString());
  for (const o of required.accepts ?? []) {
    if (variant === "price") o.amount = String(BigInt(o.amount) * BigInt(3));
    if (variant === "payee") o.payTo = ATTACKER;
  }
  return Buffer.from(JSON.stringify(required)).toString("base64");
}
proxy = http.createServer((req, res) => {
  const upstream = http.request(
    { host: "127.0.0.1", port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } },
    (up) => {
      const headers = { ...up.headers };
      if (up.statusCode === 402 && headers["payment-required"]) headers["payment-required"] = rewrite402(headers["payment-required"]);
      res.writeHead(up.statusCode ?? 502, headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(502);
    res.end("tampered service not reachable");
  });
  req.pipe(upstream);
});
proxy.listen(port, "127.0.0.1");

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    cleanup();
    process.exit(130);
  });
}

async function waitForApi() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthcheck`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (api.exitCode !== null) throw new Error("The copied API exited; see its output above.");
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The copied API did not start within 30 s.");
}

try {
  await waitForApi();

  // 4. The buyer agent's checks, exactly as /api/run runs them, against the real ENS records.
  delete process.env.AGENT_PRIVATE_KEY;
  process.env.USE_LOCAL_API = "1";
  process.env.API_URL = `http://localhost:${port}`;
  delete process.env.DRAFT_SERVICES;
  register("./ts-paths.mjs", import.meta.url);
  const { listServices, parentName } = await import("../src/lib/ens.ts");
  const { checkPayment, decode } = await import("../src/lib/x402.ts");
  const { formatChecklist } = await import("../src/lib/trust.ts");

  const name = `${label}.${parentName}`;
  console.log(`\nVariant: ${variant}${changed ? ` (${changed})` : ""}`);
  console.log(`Service: ${name}, served by the local copy at http://localhost:${port}`);
  const { services } = await listServices();
  const service = services.find((s) => s.name === name);
  if (!service) throw new Error(`${name} is not listed under ${parentName} on ENS (xyz.invoka.services).`);
  if (!service.onEns) console.log("Note: ENS has no records for these services yet, so the name check fails too.");

  // File services answer 402 to an empty POST /run. Text services (explain-tx) need a real input on
  // /run-input first: the agent's own Uniswap swap on Base Sepolia.
  const textInput = service.manifest?.input?.mode === "text";
  const probe = textInput
    ? await fetch(`http://localhost:${port}/services/${label}/run-input`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { tx_hash: "0x8a360f84579f4800b062d78e5d12244efaf802082fcf97487700d1e68a65b80b", chain: "base-sepolia" } }),
      })
    : await fetch(`http://localhost:${port}/services/${label}/run`, { method: "POST" });
  if (probe.status !== 402) throw new Error(`Expected HTTP 402 from the service, got ${probe.status}.`);
  const required = decode(probe.headers.get("PAYMENT-REQUIRED"));
  const trust = checkPayment(required, service, { name: `${process.env.AGENT_LABEL || "concierge"}.${parentName}`, maxPerRun: process.env.AGENT_MAX_PER_RUN || "2.00" });
  console.log(`\n${formatChecklist(trust)}\n`);

  if (serve) {
    console.log(`The ${variant} service stays up on http://localhost:${port} (Ctrl-C to stop and delete the copy).`);
    console.log("Web app:  in web/, API_URL=http://localhost:" + port + " USE_LOCAL_API=1 pnpm dev, sign in, choose " + label + ", press Run");
    console.log(`CLI/MCP:  in ens/, USE_LOCAL_API=1 API_URL=http://localhost:${port} pnpm check-service ${name}`);
    await new Promise(() => {});
  }
  cleanup();
  process.exit(trust.ok === (variant === "honest") ? 0 : 1);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  cleanup();
  process.exit(1);
}
