import { NextResponse, type NextRequest } from "next/server";
import { withAgentLock } from "@/lib/agent-lock";
import { getSessionAddress } from "@/lib/session";
import { registrarHasGas } from "@/lib/user-agents/ens";
import { checkListing } from "@/lib/market/check";
import {
  MARKET_NAME,
  listMarketServices,
  listingsOf,
  marketNameOf,
  marketNamespace,
  marketRegistrarConfigured,
  registerSellerName,
  sellerOwner,
} from "@/lib/market/ens";
import { MIN_PRICE, maxPerWallet, maxPrice, sellerListingEnabled, sellerRecords, type ListingInput } from "@/lib/market/listing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Up to three Sepolia transactions, each waited for.
export const maxDuration = 300;

const noStore = { "Cache-Control": "private, no-store" };

/**
 * GET /api/market: the third-party services listed under market.<parent>, and whether this server
 * lets sellers list (SELLER_LISTING=1). With a session, also the labels the wallet has listed.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const wallet = getSessionAddress(request);
  try {
    const directory = await listMarketServices();
    return NextResponse.json({
      ...directory,
      listing: {
        enabled: sellerListingEnabled(),
        ready: sellerListingEnabled() && marketRegistrarConfigured() && directory.ready,
        minPrice: MIN_PRICE,
        maxPrice: maxPrice(),
        maxPerWallet: maxPerWallet(),
      },
      mine: wallet ? directory.services.filter((s) => s.seller?.toLowerCase() === wallet).map((s) => s.label) : [],
    }, { headers: noStore });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message.split("\n")[0] : "Could not read the market." }, { status: 502 });
  }
}

// A brake on listing, per server instance: each new listing costs the registrar gas.
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_WINDOW = 10;
const recent: number[] = [];
const recentByWallet = new Map<string, number>();
function rateLimited(wallet: string): string | null {
  const now = Date.now();
  while (recent.length && now - recent[0] > WINDOW_MS) recent.shift();
  const last = recentByWallet.get(wallet);
  if (last && now - last < 30_000) return "Please wait a few seconds before trying again.";
  if (recent.length >= MAX_PER_WINDOW) return "Many services were listed just now. Try again in a few minutes.";
  recent.push(now);
  recentByWallet.set(wallet, now);
  return null;
}

/**
 * POST /api/market: list the signed-in wallet's service as <label>.market.<parent>.
 * Body: {label, description, price, payee?, endpoint, mcp?, a2a?, code?, source?, dryRun?}.
 * The endpoint is called unpaid first and must answer 402 asking for exactly this price and payee.
 * With dryRun: true, only the checks run and the records that would be written are returned.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!sellerListingEnabled()) return NextResponse.json({ error: "Listing services is not open on this server." }, { status: 404 });
  const wallet = getSessionAddress(request);
  if (!wallet || !/^0x[0-9a-f]{40}$/.test(wallet)) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as (ListingInput & { dryRun?: unknown }) | null;
  if (!body) return NextResponse.json({ error: "Send the listing as JSON." }, { status: 400 });

  const check = await checkListing(body, wallet);
  if (!check.listing || check.problems) {
    return NextResponse.json({ error: "The listing has problems.", problems: check.problems, probe: check.probe }, { status: 400, headers: noStore });
  }
  const listing = check.listing;
  const name = marketNameOf(listing.label);
  let ns;
  try {
    ns = await marketNamespace();
  } catch {
    return NextResponse.json({ error: "Could not read ENS right now." }, { status: 503 });
  }
  const owner = ns ? await sellerOwner(listing.label, ns).catch(() => undefined) : null;
  if (owner === undefined) return NextResponse.json({ error: "Could not read ENS right now." }, { status: 503 });
  if (owner && owner.toLowerCase() !== wallet) return NextResponse.json({ error: `${name} is taken.`, problems: { label: "That name is taken." } }, { status: 409 });
  if (body.dryRun === true) {
    return NextResponse.json({
      ok: true, name, listing, records: sellerRecords(listing, MARKET_NAME), probe: check.probe, alreadyYours: Boolean(owner), marketReady: Boolean(ns),
    }, { headers: noStore });
  }
  if (!ns) return NextResponse.json({ error: `${MARKET_NAME} is not set up on ENS yet.` }, { status: 503 });

  if (!marketRegistrarConfigured()) return NextResponse.json({ error: "Listing is not set up on this server yet (ENS_REGISTRAR_KEY)." }, { status: 503 });
  const mine = await listingsOf(wallet).catch((): string[] => []);
  if (!mine.includes(listing.label) && mine.length >= maxPerWallet()) {
    return NextResponse.json({ error: `A wallet can list at most ${maxPerWallet()} services.` }, { status: 429 });
  }
  const limited = rateLimited(wallet);
  if (limited) return NextResponse.json({ error: limited }, { status: 429 });

  return withAgentLock(`market:${listing.label}`, async () => {
    try {
      if (!(await registrarHasGas())) return NextResponse.json({ error: "Listing is paused for a moment. Try again later." }, { status: 503 });
      const txs = await registerSellerName({ listing, owner: wallet });
      return NextResponse.json({ name, listing, txs, alreadyYours: Boolean(owner) }, { status: 201, headers: noStore });
    } catch (err) {
      console.warn("Listing failed:", err instanceof Error ? err.message.split("\n")[0] : err);
      const message = err instanceof Error && /just taken/.test(err.message) ? err.message : "Could not finish the listing. Try again: it continues where it stopped.";
      return NextResponse.json({ error: message }, { status: 502 });
    }
  });
}
