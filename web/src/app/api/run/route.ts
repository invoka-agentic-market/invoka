import { NextRequest, NextResponse } from "next/server";
import { formatEther, formatUnits } from "viem";
import { demoOnly, LAST_PURCHASE_KEY, listServices, recordPurchaseOnEns, serviceEndpoint } from "@/lib/ens";
import { getAgentFor, type BuyerAgent } from "@/lib/buyer";
import { getSessionAddress } from "@/lib/session";
import { fundPayment, type Funding } from "@/lib/swap";
import { requestTopUpIfLow, topUpStep } from "@/lib/particle-topup";
import {
  checkPayment,
  decode,
  explorerTx,
  signPayment,
  type PaymentRequired,
  type Settlement,
  type TrustResult,
} from "@/lib/x402";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Paying, reading the files and running the analysis can take a while.
export const maxDuration = 300;

interface Step {
  title: string;
  detail: string;
  link?: string;
}

/**
 * The buyer agent runs a service for the signed-in user and pays it with x402.
 *
 * 1. Find the service by its ENS name; its run URL comes from the ENS records.
 * 2. Ask without paying: a paid service answers 402 + PAYMENT-REQUIRED.
 * 3. Run the agent's four checks (lib/trust.ts): the name resolves, the running code hash is the
 *    one on ENS, the 402 terms are the ENS terms, the price is within the cap. Any failure: the
 *    agent refuses, signs nothing, and the response carries the checklist (`trust`). If the agent is short of that token, it buys exactly the missing amount on
 *    Uniswap first (lib/swap.ts); if that fails, nothing is paid.
 * 4. Sign the payment and send the files with PAYMENT-SIGNATURE.
 * 5. The service settles through the facilitator and returns PAYMENT-RESPONSE.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = demoOnly ? null : getSessionAddress(request);
  if (!demoOnly && !user) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const steps: Step[] = [];
  const name = request.nextUrl.searchParams.get("name") ?? "";
  const { services } = await listServices();
  const service = services.find((s) => s.name === name);
  const path = `/services/${service?.label}/${demoOnly ? "run-demo" : "run"}`;
  const runUrl = serviceEndpoint(service?.manifest?.endpoints?.run, path);
  if (!service || !runUrl) {
    return NextResponse.json({ error: `No runnable service named '${name}'.` }, { status: 404 });
  }
  steps.push({ title: "Found on ENS", detail: `${service.name} → ${runUrl}` });

  // Public demo mode (Vercel): the bundled sample runs for free, nothing is paid.
  if (demoOnly) {
    try {
      const upstream = await fetch(runUrl, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20000) });
      const text = await upstream.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text || "Unexpected non-JSON response." };
      }
      return NextResponse.json(payload, { status: upstream.status });
    } catch {
      return NextResponse.json({ error: "Could not reach the demo API." }, { status: 502 });
    }
  }

  // Who pays: the user's own agent (USER_AGENTS=1, once created), else the house agent.
  let buyer: BuyerAgent;
  try {
    buyer = await getAgentFor(user);
  } catch (err) {
    console.warn("Could not load the user's agent:", err instanceof Error ? err.message.split("\n")[0] : err);
    return NextResponse.json({ error: "Could not load your agent right now. Nothing was paid. Try again.", steps }, { status: 503 });
  }

  // Hosted: the browser already put the files in private Blob storage, so the service
  // reads them from there (JSON body). Locally the files are sent along (multipart).
  let send: (headers: Record<string, string>, probe: boolean) => Promise<Response>;
  const json = (request.headers.get("content-type") ?? "").includes("application/json");
  if (json) {
    const input = (await request.json().catch(() => null)) as {
      uploads?: unknown;
      goal?: unknown;
      noise_threshold_percent?: unknown;
      input?: unknown;
    } | null;
    const goal = typeof input?.goal === "string" ? input.goal.slice(0, 2000) : null;
    if (service.manifest?.input?.mode === "text") {
      // Text-input services (explain-tx): no files, the fields go as {"input": {...}}.
      const fields = input?.input && typeof input.input === "object" ? (input.input as Record<string, unknown>) : {};
      const values = Object.fromEntries(
        Object.entries(fields)
          .filter(([k, v]) => typeof v === "string" && v.trim() && k in (service.manifest?.input?.fields ?? {}))
          .map(([k, v]) => [k, (v as string).trim().slice(0, 200)]),
      );
      const url = serviceEndpoint(service.manifest?.endpoints?.run_input ?? service.manifest?.endpoints?.run, `/services/${service.label}/run-input`);
      if (!url) return NextResponse.json({ error: `${service.name} has no run-input endpoint.`, steps }, { status: 404 });
      const body = JSON.stringify({ input: values, user, goal, include_result: true });
      send = (headers) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    } else {
      const uploads = Array.isArray(input?.uploads) ? input.uploads.filter((u): u is string => typeof u === "string") : [];
      if (!uploads.length || uploads.length > 10 || uploads.some((u) => !u.startsWith("invoka-uploads/") || !u.includes(`/${user}/`))) {
        return NextResponse.json({ error: "Upload your .mzML files first.", steps }, { status: 400 });
      }
      const url = serviceEndpoint(service.manifest?.endpoints?.run_from_urls, `/services/${service.label}/run-from-urls`);
      if (!url) return NextResponse.json({ error: `${service.name} cannot read uploaded files.`, steps }, { status: 404 });
      const noise = Number(input?.noise_threshold_percent);
      const body = JSON.stringify({
        uploads,
        user,
        goal,
        noise_threshold_percent: Number.isFinite(noise) ? noise : null,
        include_result: true,
      });
      send = (headers) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    }
  } else {
    const form = await request.formData();
    form.set("user", user!);
    send = (headers, probe) => fetch(runUrl, { method: "POST", body: probe ? new FormData() : form, headers });
  }

  let funding: Funding | null = null;
  let trust: TrustResult | null = null;
  try {
    // 2. Ask the price (the service answers 402 before reading any file).
    const probe = await send({}, true);
    let paymentHeader: string | null = null;
    if (probe.status === 402) {
      const required = decode<PaymentRequired>(probe.headers.get("PAYMENT-REQUIRED"));
      steps.push({
        title: "Service asked to be paid (HTTP 402)",
        detail: required?.resource?.description ?? `${service.name} sent no valid PAYMENT-REQUIRED header`,
      });
      // 3. The four checks. A refusal returns before anything is swapped or signed.
      trust = checkPayment(required, service, buyer);
      if (!trust.ok || !trust.option || !required) {
        steps.push({ title: "Refused to pay", detail: trust.reason ?? "A pre-payment check failed. Nothing was signed." });
        return NextResponse.json(
          { error: trust.reason, refused: true, trust, agent: { name: buyer.name, address: buyer.address, kind: buyer.kind }, steps },
          { status: 409 },
        );
      }
      const option = trust.option;
      steps.push({
        title: "Checked against ENS",
        detail: `code ${(service.manifest?.code_sha256 ?? "").slice(0, 10)}… matches ENS; pay ${service.price} to ${service.name} (${option.payTo.slice(0, 8)}…) on ${option.network}; within the ${buyer.maxPerRun} USDC cap`,
      });
      // Uniswap: hold the token before paying with it (exact output, ETH in).
      const token = { symbol: service.payment?.symbol ?? "USDC", decimals: service.payment?.decimals ?? 6 };
      funding = await fundPayment(option, token, (text) => steps.push({ title: "No Uniswap swap", detail: text }), buyer.account);
      if (funding) {
        const api = funding.apiQuote
          ? `; Trading API quoted ${formatEther(BigInt(funding.apiQuote.amountIn))} ETH`
          : "";
        steps.push({
          title: "Funded by a Uniswap swap",
          detail: `${formatEther(BigInt(funding.amountIn))} ETH → ${formatUnits(BigInt(funding.amountOut), token.decimals)} ${token.symbol} (v3 pool, ${funding.fee / 10000}% fee${api})`,
          link: funding.link,
        });
      }
      paymentHeader = await signPayment(required, option, buyer.account);
      steps.push({ title: `${buyer.name} signed the payment`, detail: "EIP-3009 authorization; no gas, no wallet pop-up" });
    } else if (probe.status >= 500) {
      throw new Error(`The service is unavailable (HTTP ${probe.status}).`);
    }

    // 4. Run with the payment. (A free service already ran on the JSON probe.)
    const upstream =
      json && !paymentHeader ? probe : await send(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}, false);
    const text = await upstream.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text || "Unexpected non-JSON response." };
    }
    if (!upstream.ok) {
      return NextResponse.json({ ...payload, funding, trust, steps }, { status: upstream.status });
    }
    // 5. Settlement proof.
    const settlement = decode<Settlement>(upstream.headers.get("PAYMENT-RESPONSE"));
    if (settlement?.transaction) {
      steps.push({
        title: "Payment settled on chain",
        detail: `${settlement.transaction.slice(0, 10)}… on ${settlement.network}`,
        link: explorerTx(settlement.network, settlement.transaction),
      });
      // ENS Enhanced Access Control: the agent writes this purchase to its own name, with its
      // own key (the owner delegated only this record). Off unless AGENT_ENS_UPDATES=1;
      // never fails the run.
      const ensTx = await recordPurchaseOnEns({
        service: service.name,
        amount: service.price ?? "",
        tx: settlement.transaction as `0x${string}`,
        network: settlement.network,
      }, buyer.kind === "user" ? buyer : undefined);
      if (ensTx) {
        steps.push({
          title: `${buyer.name} recorded the purchase on its ENS name`,
          detail: buyer.kind === "user"
            ? `${LAST_PURCHASE_KEY}, written with its own key (the only record its key may set)`
            : `${LAST_PURCHASE_KEY}, written with its own key (delegated by the ENS owner)`,
          link: `https://sepolia.etherscan.io/tx/${ensTx}`,
        });
      }
    }
    // Bloxchain: when the agent is low on ETH it asks the lab's governed account for a top-up, which the
    // lab manager must approve. Off unless AGENT_TOPUP=bloxchain; never fails the run.
    const topUp = await requestTopUpIfLow(buyer);
    if (topUp) steps.push(topUpStep(topUp, buyer.name));
    return NextResponse.json({ ...payload, settlement, funding, topUp, trust, agent: { name: buyer.name, address: buyer.address, kind: buyer.kind }, steps });
  } catch (err) {
    const topUp = await requestTopUpIfLow(buyer);
    if (topUp) steps.push(topUpStep(topUp, buyer.name));
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err), funding, topUp, trust, steps },
      { status: 502 },
    );
  }
}
