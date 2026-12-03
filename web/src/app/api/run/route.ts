import { NextRequest, NextResponse } from "next/server";
import { listServices } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Run a service chosen by ENS name, for the signed-in wallet. The run URL comes
 * from the service's manifest (ENS record agent-endpoint[web]). The API checks the
 * payment on chain and that the signed-in wallet sent it (`payer`).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const payer = getSessionAddress(request);
  if (!payer) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const name = request.nextUrl.searchParams.get("name") ?? "";
  const { services } = await listServices();
  const service = services.find((s) => s.name === name);
  const runUrl = service?.manifest?.endpoints?.run;
  if (!service || !runUrl) {
    return NextResponse.json({ error: `No runnable service named '${name}'.` }, { status: 404 });
  }

  const form = await request.formData();
  form.set("payer", payer);
  try {
    const upstream = await fetch(runUrl, { method: "POST", body: form });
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
      { error: `Could not reach ${runUrl}: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
