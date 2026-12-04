import { listServices } from "./ens";
import { verifyParticle } from "./particle";
import { fundingMode, quoteAnalysis, verifySwap } from "./sponsor-chain";

export async function getSponsorPlan() {
  const [directory, quote, particle, swap] = await Promise.allSettled([
    listServices(), quoteAnalysis(), verifyParticle(), verifySwap(process.env.UNISWAP_SWAP_TX),
  ]);
  const service = directory.status === "fulfilled"
    ? directory.value.services.find((entry) => entry.label === "gcms-profile")
    : undefined;
  const ensVerified = Boolean(service?.onEns && service.codeMatchesEns);
  const funding = quote.status === "fulfilled" ? quote.value : null;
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
      swap: swap.status === "fulfilled" ? swap.value : null,
    },
    particle: particle.status === "fulfilled" ? particle.value : null,
    decision: !ensVerified ? "await-ens" : !funding ? "await-quote" : !funding.withinBudget ? "over-budget" : "propose",
  } as const;
}
