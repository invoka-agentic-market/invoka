import { listServices } from "./ens";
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
  const funding = quote.status === "fulfilled" ? quote.value : null;
  const recorded = swap.status === "fulfilled" ? swap.value : null;
  return {
    service: service ? {
      name: service.name,
      source: service.onEns ? "ens" : "draft",
      codeMatches: service.codeMatchesEns,
    } : null,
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
