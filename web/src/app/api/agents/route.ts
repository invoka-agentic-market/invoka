import { NextResponse, type NextRequest } from "next/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { withAgentLock } from "@/lib/agent-lock";
import { userAgentsEnabled, userAgentsReady } from "@/lib/buyer";
import { getSessionAddress } from "@/lib/session";
import { agentView } from "@/lib/user-agents/view";
import {
  MAX_PER_RUN_CHOICES,
  NAMESPACE,
  checkLabel,
  labelProblem,
  nameOwner,
  registerAgentName,
  registrarHasGas,
} from "@/lib/user-agents/ens";
import { encryptKey, loadAgentRecord, saveAgentRecord, type AgentRecord } from "@/lib/user-agents/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Three Sepolia transactions, each waited for.
export const maxDuration = 300;

const off = () => NextResponse.json({ error: "Personal agents are not available here." }, { status: 404 });
const noStore = { "Cache-Control": "private, no-store" };

/** GET /api/agents?label=name: is <name>.agents.<parent> free? */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!userAgentsEnabled()) return off();
  const label = request.nextUrl.searchParams.get("label") ?? "";
  try {
    return NextResponse.json({ label, name: `${label}.${NAMESPACE}`, ...(await checkLabel(label)) }, { headers: noStore });
  } catch {
    return NextResponse.json({ label, available: false, reason: "Could not check ENS right now." }, { status: 503, headers: noStore });
  }
}

// A simple brake on creation, per server instance: each new agent costs the registrar gas.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 10;
const recent: number[] = [];
const recentByWallet = new Map<string, number>();
function rateLimited(wallet: string): string | null {
  const now = Date.now();
  while (recent.length && now - recent[0] > WINDOW_MS) recent.shift();
  const last = recentByWallet.get(wallet);
  if (last && now - last < 30_000) return "Please wait a few seconds before trying again.";
  if (recent.length >= MAX_PER_WINDOW) return "Many agents were created just now. Try again in a few minutes.";
  recent.push(now);
  recentByWallet.set(wallet, now);
  return null;
}

/**
 * POST /api/agents {label, maxPerRun}: create the signed-in wallet's own buyer agent.
 * The server makes a new key (kept encrypted), registers <label>.agents.<parent> owned by the
 * user's wallet, and writes its records. One agent per wallet. A creation that stopped half-way
 * is resumed by posting again.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!userAgentsEnabled()) return off();
  if (!userAgentsReady()) return NextResponse.json({ error: "Personal agents are not set up on this server yet." }, { status: 503 });
  const wallet = getSessionAddress(request);
  if (!wallet || !/^0x[0-9a-f]{40}$/.test(wallet)) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const body = (await request.json().catch(() => null)) as { label?: unknown; maxPerRun?: unknown } | null;
  const label = typeof body?.label === "string" ? body.label.trim().toLowerCase() : "";
  const problem = labelProblem(label);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  const maxPerRun = MAX_PER_RUN_CHOICES.find((c) => c === body?.maxPerRun);
  if (!maxPerRun) return NextResponse.json({ error: `Pick a limit: ${MAX_PER_RUN_CHOICES.join(", ")} USDC.` }, { status: 400 });
  const limited = rateLimited(wallet);
  if (limited) return NextResponse.json({ error: limited }, { status: 429 });

  return withAgentLock(`create:${wallet}`, async () => {
    try {
      let record = await loadAgentRecord(wallet);
      if (record) {
        const owner = await nameOwner(record.label);
        if (owner && owner.toLowerCase() === wallet) {
          return NextResponse.json({ error: "You already have an agent.", agent: await agentView(wallet) }, { status: 409 });
        }
        // A creation that stopped half-way: resume it, under the new name if the user picked one.
        if (record.name !== `${record.label}.${NAMESPACE}`) record = { ...record, name: `${record.label}.${NAMESPACE}` };
        if (record.label !== label || owner) {
          const check = await checkLabel(label);
          if (!check.available) return NextResponse.json({ error: check.reason }, { status: 409 });
          record = { ...record, label, name: `${label}.${NAMESPACE}`, maxPerRun };
          await saveAgentRecord(record);
        }
      } else {
        const check = await checkLabel(label);
        if (!check.available) return NextResponse.json({ error: check.reason }, { status: 409 });
        // The key is saved (encrypted) before any transaction, so it can never be lost.
        const key = generatePrivateKey();
        const address = privateKeyToAccount(key).address;
        const fresh: AgentRecord = {
          version: 1,
          owner: wallet,
          label,
          name: `${label}.${NAMESPACE}`,
          address,
          maxPerRun,
          createdAt: new Date().toISOString(),
          key: encryptKey(key, wallet, address),
        };
        try {
          await saveAgentRecord(fresh, true);
        } catch {
          return NextResponse.json({ error: "Your agent is already being created." }, { status: 409 });
        }
        record = fresh;
      }
      if (!(await registrarHasGas())) {
        return NextResponse.json({ error: "Creating agents is paused for a moment. Try again later." }, { status: 503 });
      }
      const txs = await registerAgentName({ label: record.label, owner: record.owner, agent: record.address, maxPerRun: record.maxPerRun });
      return NextResponse.json({ agent: await agentView(wallet), txs }, { status: 201, headers: noStore });
    } catch (err) {
      console.warn("Agent creation failed:", err instanceof Error ? err.message.split("\n")[0] : err);
      const message = err instanceof Error && /just taken/.test(err.message) ? err.message : "Could not finish creating your agent. Try again: it continues where it stopped.";
      return NextResponse.json({ error: message }, { status: 502 });
    }
  });
}
