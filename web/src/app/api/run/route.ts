import { NextRequest, NextResponse } from "next/server";
import { demoOnly, listServices, serviceEndpoint } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Run a service chosen by ENS name, for the signed-in wallet. The run URL comes
 * from the service's manifest (ENS record agent-endpoint[web]). The API checks the
 * payment on chain and that the signed-in wallet sent it (`payer`).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const payer = demoOnly ? null : getSessionAddress(request);
  if (!demoOnly && !payer) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const name = request.nextUrl.searchParams.get("name") ?? "";
  const { services } = await listServices();
  const service = services.find((s) => s.name === name);
  const path = `/services/${service?.label}/${demoOnly ? "run-demo" : "run"}`;
  const runUrl = serviceEndpoint(service?.manifest?.endpoints?.run, path);
  if (!service || !runUrl) {
    return NextResponse.json({ error: `No runnable service named '${name}'.` }, { status: 404 });
  }

  try {
    const body = payer ? await request.formData() : undefined;
    if (body && payer) body.set("payer", payer);
    const upstream = await fetch(runUrl, {
      method: "POST", body, redirect: demoOnly ? "error" : "follow",
      signal: demoOnly ? AbortSignal.timeout(20000) : undefined,
    });
    const text = await upstream.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text || "Unexpected non-JSON response." };
    }
    return NextResponse.json(payload, { status: upstream.status });
  } catch (err) {
    return NextResponse.json(
      { error: demoOnly ? "Could not reach the demo API." : `Could not reach ${runUrl}: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
