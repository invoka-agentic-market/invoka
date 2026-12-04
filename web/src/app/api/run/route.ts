import { NextRequest, NextResponse } from "next/server";
import { demoOnly, listServices, serviceEndpoint } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";
import { conciergeConfigured, conciergeFetch } from "@/lib/concierge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Step {
  title: string;
  detail: string;
  link?: string;
}

/**
 * Run a service for the signed-in user. Paid runs go through the buyer agent
 * service (ens/src/concierge.ts), which holds its own key, checks the 402
 * request against ENS and pays with x402. This app never holds that key.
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

  if (!conciergeConfigured) {
    return NextResponse.json({ error: "The buyer agent service is not configured.", steps }, { status: 503 });
  }
  try {
    const upstream = await conciergeFetch(`/run?name=${encodeURIComponent(service.name)}`, {
      method: "POST",
      headers: { "content-type": request.headers.get("content-type") ?? "", "x-invoka-user": user! },
      body: request.body,
      duplex: "half",
    } as RequestInit);
    const text = await upstream.text();
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text || "Unexpected response from the buyer agent." };
    }
    const agentSteps = Array.isArray(payload.steps) ? (payload.steps as Step[]) : [];
    return NextResponse.json({ ...payload, steps: agentSteps.length ? agentSteps : steps }, { status: upstream.status });
  } catch {
    return NextResponse.json({ error: "The buyer agent service is not running.", steps }, { status: 502 });
  }
}
