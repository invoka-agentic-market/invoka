import { listServices } from "./ens";
import { verifyParticle } from "./particle";
import { quoteAnalysis } from "./sponsor-chain";

export async function getSponsorPlan() {
  const [directory, quote, particle] = await Promise.allSettled([listServices(), quoteAnalysis(), verifyParticle()]);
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
    particle: particle.status === "fulfilled" ? particle.value : null,
    decision: !ensVerified ? "await-ens" : !funding ? "await-quote" : !funding.withinBudget ? "over-budget" : "propose",
  } as const;
}
