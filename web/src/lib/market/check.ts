/**
 * The server-side check of a listing: the form's values, then a live unpaid call to the endpoint,
 * whose 402 must ask for exactly the price, payee, network and token the listing will publish.
 * Server-only.
 */
import { paymentProblems, validateListing, type Listing, type ListingInput } from "@/lib/market/listing";
import { allowLocal, probeEndpoint } from "@/lib/market/net";

export interface ListingCheck {
  listing: Listing | null;
  /** field → message; "endpoint" also carries the 402 problems. */
  problems: Record<string, string> | null;
  probe: { status: number; matches: boolean } | null;
}

export async function checkListing(body: ListingInput, wallet: string): Promise<ListingCheck> {
  const valid = validateListing(body, wallet, { allowLocal: allowLocal() });
  if (!valid.listing) return { listing: null, problems: valid.problems, probe: null };
  const listing = valid.listing;
  let probe: Awaited<ReturnType<typeof probeEndpoint>>;
  try {
    probe = await probeEndpoint(listing.endpoint);
  } catch (err) {
    const why = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return { listing, problems: { endpoint: `Could not reach the endpoint: ${why}` }, probe: null };
  }
  if (probe.status !== 402) {
    return {
      listing,
      problems: { endpoint: `An unpaid POST must answer HTTP 402 with PAYMENT-REQUIRED; it answered ${probe.status}.` },
      probe: { status: probe.status, matches: false },
    };
  }
  const problems = paymentProblems(probe.required, listing);
  return {
    listing,
    problems: problems.length ? { endpoint: problems.join(" ") } : null,
    probe: { status: probe.status, matches: problems.length === 0 },
  };
}
