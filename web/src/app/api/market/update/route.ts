import { NextResponse, type NextRequest } from "next/server";
import { getSessionAddress } from "@/lib/session";
import { checkListing } from "@/lib/market/check";
import { MARKET_NAME, marketNameOf, sellerOwner, sellerResolver, updateCall } from "@/lib/market/ens";
import { sellerRecords, type ListingInput } from "@/lib/market/listing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/market/update: prepare the seller's own record update. The server checks the new values
 * (including the endpoint's 402) and returns one multicall on the seller's resolver, which the
 * seller signs and sends from their wallet on Sepolia. The server cannot change a seller's records.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const wallet = getSessionAddress(request);
  if (!wallet) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as ListingInput | null;
  if (!body) return NextResponse.json({ error: "Send the listing as JSON." }, { status: 400 });
  const check = await checkListing(body, wallet);
  if (!check.listing || check.problems) {
    return NextResponse.json({ error: "The listing has problems.", problems: check.problems, probe: check.probe }, { status: 400 });
  }
  const listing = check.listing;
  const name = marketNameOf(listing.label);
  try {
    const owner = await sellerOwner(listing.label);
    if (!owner || owner.toLowerCase() !== wallet) return NextResponse.json({ error: `${name} is not yours.` }, { status: 403 });
    const resolver = await sellerResolver(listing.label);
    if (!resolver) return NextResponse.json({ error: `${name} has no resolver.` }, { status: 409 });
    const records = sellerRecords(listing, MARKET_NAME);
    return NextResponse.json({ name, records, tx: { chainId: 11155111, to: resolver, data: updateCall(name, listing, records) } });
  } catch {
    return NextResponse.json({ error: "Could not read ENS right now." }, { status: 503 });
  }
}
