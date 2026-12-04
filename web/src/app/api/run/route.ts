import { NextRequest, NextResponse } from "next/server";
import { demoOnly, listServices, serviceEndpoint } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";
import {
  agent,
  choosePayment,
  decode,
  explorerTx,
  signPayment,
  type PaymentRequired,
  type Settlement,
} from "@/lib/x402";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
 * 3. Check the request against ENS (addr, token, network, price) and the cap.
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

  const form = await request.formData();
  form.set("user", user!);

  try {
    // 2. Ask the price (no files sent yet).
    const probe = await fetch(runUrl, { method: "POST", body: new FormData() });
    let paymentHeader: string | null = null;
    if (probe.status === 402) {
      const required = decode<PaymentRequired>(probe.headers.get("PAYMENT-REQUIRED"));
      if (!required) throw new Error("The service answered 402 without a valid PAYMENT-REQUIRED header.");
      steps.push({ title: "Service asked to be paid (HTTP 402)", detail: required.resource?.description ?? service.name });
      // 3. + 4. Check against ENS, then sign.
      const option = choosePayment(required, service);
      steps.push({
        title: "Checked against ENS",
        detail: `pay ${service.price} to ${service.name} (${option.payTo.slice(0, 8)}…) on ${option.network}; within the ${agent.maxPerRun} USDC cap`,
      });
      paymentHeader = await signPayment(required, option);
      steps.push({ title: `${agent.name} signed the payment`, detail: "EIP-3009 authorization; no gas, no wallet pop-up" });
    } else if (probe.status >= 500) {
      throw new Error(`The service is unavailable (HTTP ${probe.status}).`);
    }

    // 4. Run with the payment.
    const upstream = await fetch(runUrl, {
      method: "POST",
      body: form,
      headers: paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {},
    });
    const text = await upstream.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text || "Unexpected non-JSON response." };
    }
    if (!upstream.ok) {
      return NextResponse.json({ ...payload, steps }, { status: upstream.status });
    }
    // 5. Settlement proof.
    const settlement = decode<Settlement>(upstream.headers.get("PAYMENT-RESPONSE"));
    if (settlement?.transaction) {
      steps.push({
        title: "Payment settled on chain",
        detail: `${settlement.transaction.slice(0, 10)}… on ${settlement.network}`,
        link: explorerTx(settlement.network, settlement.transaction),
      });
    }
    return NextResponse.json({ ...payload, settlement, agent: { name: agent.name, address: agent.address }, steps });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err), steps },
      { status: 502 },
    );
  }
}
