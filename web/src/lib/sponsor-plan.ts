import { LAST_PURCHASE_KEY, listServices, parentName, readText, type ServiceEntry } from "./ens";
import { userAgentsReady } from "./buyer";
import { verifyParticle } from "./particle";
import { ANALYSIS_PRICE, fundingMode, quoteAnalysis, tradingApiQuote, USDC, verifySwap } from "./sponsor-chain";
import { agent } from "./x402";

// A read-only quote needs a swapper address: the agent's own when it is configured.
const QUOTE_SWAPPER = "0xa888841a5eF670Fe103BD050a6386800daAA8A94";

export async function getSponsorPlan() {
  const swapTx = process.env.UNISWAP_SWAP_TX?.trim();
  const [directory, quote, particle, swap, api] = await Promise.allSettled([
    listServices(), quoteAnalysis(), verifyParticle(), verifySwap(swapTx),
    tradingApiQuote(USDC, ANALYSIS_PRICE, agent.address ?? QUOTE_SWAPPER),
  ]);
  const service = directory.status === "fulfilled"
    ? directory.value.services.find((entry) => entry.label === "gcms-profile")
    : undefined;
  const ensVerified = Boolean(service?.onEns && service.codeMatchesEns);
  const ens = await ensOverview(directory.status === "fulfilled" ? directory.value : null);
  const funding = quote.status === "fulfilled" ? quote.value : null;
  const recorded = swap.status === "fulfilled" ? swap.value : null;
  return {
    service: service ? {
      name: service.name,
      source: service.onEns ? "ens" : "draft",
      codeMatches: service.codeMatchesEns,
    } : null,
    /** Every service under the parent name, the house buyer agent and where users' own agents live. */
    ens,
    quote: funding,
    /** How the buyer agent funds payments (AGENT_FUNDING), and a recorded funding swap checked on chain. */
    uniswap: {
      funding: fundingMode(process.env.AGENT_FUNDING),
      swap: recorded ? {
        ...recorded,
        /** True when the buyer agent itself sent the recorded swap. */
        byAgent: Boolean(agent.address && recorded.from.toLowerCase() === agent.address.toLowerCase()),
      } : null,
      /** UNISWAP_SWAP_TX is set but did not check out on chain (or the RPC failed). */
      swapUnverified: Boolean(swapTx) && !recorded,
      /** The Uniswap Trading API's quote for the same 0.50 USDC (only with UNISWAP_API_KEY). */
      tradingApi: {
        configured: Boolean(process.env.UNISWAP_API_KEY?.trim()),
        quote: api.status === "fulfilled" ? api.value : null,
        error: api.status === "rejected"
          ? String(api.reason instanceof Error ? api.reason.message : api.reason).slice(0, 200)
          : null,
      },
    },
    particle: particle.status === "fulfilled" ? particle.value : null,
    decision: !ensVerified ? "await-ens" : !funding ? "await-quote" : !funding.withinBudget ? "over-budget" : "propose",
  } as const;
}

interface LastPurchase { service?: string; amount?: string; network?: string; tx?: string; at?: string }

/** The ENS side of the page: all published services, the buyer agent and its last purchase. */
async function ensOverview(directory: { parent: string; chain: string; source: "ens" | "api"; services: ServiceEntry[] } | null) {
  const agentName = `${process.env.AGENT_LABEL || "concierge"}.${parentName}`;
  const services = directory?.services ?? [];
  const [a2a, agentDescription, lastPurchase] = await Promise.all([
    Promise.all(services.map((s) => (s.onEns ? readText(s.name, "agent-endpoint[a2a]") : Promise.resolve(null)))),
    readText(agentName, "description"),
    readText(agentName, LAST_PURCHASE_KEY),
  ]);
  let purchase: LastPurchase | null = null;
  try {
    purchase = lastPurchase ? (JSON.parse(lastPurchase) as LastPurchase) : null;
  } catch {
    purchase = null;
  }
  return {
    parent: directory?.parent ?? parentName,
    chain: directory?.chain ?? null,
    /** "ens" when the list was read from ENS; "api" when ENS had nothing and the API's draft is shown. */
    source: directory?.source ?? null,
    services: services.map((s, i) => ({
      name: s.name,
      label: s.label,
      title: s.manifest?.title || s.records.description || s.label,
      price: s.price,
      payTo: s.address,
      onEns: s.onEns,
      /** True: the code hash on ENS matches the running service. False: it differs. Null: not checkable. */
      codeMatches: s.codeMatchesEns,
      runs: s.trackRecord?.runs ?? null,
      links: {
        web: s.records["agent-endpoint[web]"] || null,
        mcp: s.records["agent-endpoint[mcp]"] || null,
        a2a: a2a[i] || null,
      },
    })),
    agent: { name: agentName, description: agentDescription, lastPurchase: purchase },
    userAgents: { namespace: `agents.${parentName}`, enabled: userAgentsReady() },
  };
}
