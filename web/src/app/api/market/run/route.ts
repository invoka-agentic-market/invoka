import { NextRequest, NextResponse } from "next/server";
import { formatEther, formatUnits } from "viem";
import { demoOnly, LAST_PURCHASE_KEY, parentName, recordPurchaseOnEns } from "@/lib/ens";
import { getAgentFor, type BuyerAgent } from "@/lib/buyer";
import { getSessionAddress } from "@/lib/session";
import { fundPayment, type Funding } from "@/lib/swap";
import { requestTopUpIfLow, topUpStep } from "@/lib/particle-topup";
import { checkPayment, decode, explorerTx, signPayment, type PaymentRequired, type Settlement } from "@/lib/x402";
import { readMarketService } from "@/lib/market/ens";
import { MARKET_LABEL } from "@/lib/market/listing";
import { decodeRequired, guardedFetch, readCapped } from "@/lib/market/net";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

interface Step {
  title: string;
  detail: string;
  link?: string;
}

const MAX_INPUT = 20_000;

/**
 * POST /api/market/run?name=<label>.market.<parent>  body {"input": <string | object>}
 *
 * The buyer agent calls a third-party service and pays it with x402, with the same checks as for a
 * first-party service: the run URL, price, payee, network and token all come from the name's ENS
 * records, the 402 must match them, and the price must be within the agent's cap. Only then does the
 * agent sign. The seller's code hash is shown as declared: nothing here can verify a seller's code.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (demoOnly) return NextResponse.json({ error: "Third-party services are not available in demo mode." }, { status: 404 });
  const user = getSessionAddress(request);
  if (!user) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const name = (request.nextUrl.searchParams.get("name") ?? "").toLowerCase();
  const suffix = `.${MARKET_LABEL}.${parentName}`;
  const label = name.endsWith(suffix) ? name.slice(0, -suffix.length) : "";
  if (!label || label.includes(".")) return NextResponse.json({ error: `No third-party service named '${name}'.` }, { status: 404 });

  const body = (await request.json().catch(() => null)) as { input?: unknown } | null;
  const input = body?.input ?? "";
  if (typeof input !== "string" && (typeof input !== "object" || input === null)) {
    return NextResponse.json({ error: "The input must be text or a JSON object." }, { status: 400 });
  }
  const payload = JSON.stringify({ input });
  if (payload.length > MAX_INPUT) return NextResponse.json({ error: "The input is too long (20 KB at most)." }, { status: 413 });

  const steps: Step[] = [];
  const service = await readMarketService(label).catch(() => null);
  if (!service?.endpoint) return NextResponse.json({ error: `${name} is not listed (no price, run URL or address on ENS).` }, { status: 404 });
  steps.push({ title: "Found on ENS", detail: `${service.name} → ${service.endpoint} (third-party, seller ${service.sellerEns ?? service.seller})` });
  steps.push({
    title: service.codeStatus === "self-declared" ? "Code hash: declared by the seller" : "No code hash",
    detail: service.codeStatus === "self-declared"
      ? `${service.records["xyz.invoka.code"]?.slice(0, 16)}… is the seller's claim; Invoka cannot check a third party's running code.`
      : "The seller published no code hash.",
  });

  let buyer: BuyerAgent;
  try {
    buyer = await getAgentFor(user);
  } catch {
    return NextResponse.json({ error: "Could not load your agent right now. Nothing was paid. Try again.", steps }, { status: 503 });
  }

  const call = (headers: Record<string, string>) =>
    guardedFetch(service.endpoint!, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...headers }, body: payload }, 60_000);

  let funding: Funding | null = null;
  try {
    const probe = await call({});
    let paymentHeader: string | null = null;
    let upstream: Response;
    if (probe.status === 402) {
      const probeText = await readCapped(probe).catch(() => "");
      let required = decodeRequired(probe.headers.get("PAYMENT-REQUIRED")) as PaymentRequired | null;
      if (!required) {
        try {
          const fromBody = JSON.parse(probeText) as PaymentRequired;
          if (Array.isArray(fromBody?.accepts)) required = fromBody;
        } catch {
          // no requirements
        }
      }
      if (!required) throw new Error("The service answered 402 without a valid PAYMENT-REQUIRED header.");
      steps.push({ title: "Service asked to be paid (HTTP 402)", detail: required.resource?.description ?? service.name });
      // The agent's four checks (lib/trust.ts); a refusal returns before anything is swapped or signed.
      const trust = checkPayment(required, service, buyer);
      if (!trust.ok || !trust.option) {
        steps.push({ title: "Refused to pay", detail: trust.reason ?? "A pre-payment check failed. Nothing was signed." });
        return NextResponse.json(
          { error: trust.reason, refused: true, trust, agent: { name: buyer.name, address: buyer.address, kind: buyer.kind }, steps },
          { status: 409 },
        );
      }
      const option = trust.option;
      steps.push({
        title: "Checked against ENS",
        detail: `pay ${service.price} to ${service.name} (${option.payTo.slice(0, 8)}…) on ${option.network}; within the ${buyer.maxPerRun} USDC cap`,
      });
      const token = { symbol: service.payment?.symbol ?? "USDC", decimals: service.payment?.decimals ?? 6 };
      funding = await fundPayment(option, token, (text) => steps.push({ title: "No Uniswap swap", detail: text }), buyer.account);
      if (funding) {
        steps.push({
          title: "Funded by a Uniswap swap",
          detail: `${formatEther(BigInt(funding.amountIn))} ETH → ${formatUnits(BigInt(funding.amountOut), token.decimals)} ${token.symbol} (v3 pool, ${funding.fee / 10000}% fee)`,
          link: funding.link,
        });
      }
      paymentHeader = await signPayment(required, option, buyer.account);
      steps.push({ title: `${buyer.name} signed the payment`, detail: "EIP-3009 authorization; no gas, no wallet pop-up" });
      upstream = await call({ "PAYMENT-SIGNATURE": paymentHeader });
    } else if (probe.ok) {
      // ENS says the service has a price, so an unpaid success is unexpected; show it, nothing was paid.
      upstream = probe;
      steps.push({ title: "The service answered without asking to be paid", detail: "Nothing was paid." });
    } else {
      throw new Error(`The service did not ask to be paid (HTTP ${probe.status}).`);
    }

    const text = await readCapped(upstream);
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      result = { text };
    }
    if (!upstream.ok) {
      const message = (result as { error?: unknown })?.error;
      return NextResponse.json(
        { error: typeof message === "string" ? message : `The service failed (HTTP ${upstream.status}).`, result, funding, steps },
        { status: upstream.status === 402 ? 402 : 502 },
      );
    }
    const settlement = decode<Settlement>(upstream.headers.get("PAYMENT-RESPONSE"));
    if (settlement?.transaction) {
      steps.push({
        title: "Payment settled on chain",
        detail: `${settlement.transaction.slice(0, 10)}… on ${settlement.network}`,
        link: explorerTx(settlement.network, settlement.transaction),
      });
      const ensTx = await recordPurchaseOnEns({
        service: service.name,
        amount: service.price ?? "",
        tx: settlement.transaction as `0x${string}`,
        network: settlement.network,
      }, buyer.kind === "user" ? buyer : undefined);
      if (ensTx) {
        steps.push({ title: `${buyer.name} recorded the purchase on its ENS name`, detail: LAST_PURCHASE_KEY, link: `https://sepolia.etherscan.io/tx/${ensTx}` });
      }
    } else if (paymentHeader) {
      steps.push({ title: "No settlement proof", detail: "The service returned a result without a PAYMENT-RESPONSE header." });
    }
    const topUp = await requestTopUpIfLow(buyer);
    if (topUp) steps.push(topUpStep(topUp, buyer.name));
    return NextResponse.json({
      service: { name: service.name, seller: service.seller, sellerEns: service.sellerEns, price: service.price, codeStatus: service.codeStatus },
      result,
      settlement,
      funding,
      topUp,
      agent: { name: buyer.name, address: buyer.address, kind: buyer.kind },
      steps,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message.split("\n")[0] : String(err), funding, steps }, { status: 502 });
  }
}
