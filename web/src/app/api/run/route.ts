import { NextRequest, NextResponse } from "next/server";
import { listServices } from "@/lib/ens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Run a service chosen by ENS name. The run URL comes from the service's
 * manifest, whose address is in its ENS record agent-endpoint[web]. Only names
 * listed under our parent name are accepted.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const name = request.nextUrl.searchParams.get("name") ?? "";
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return NextResponse.json({ error: "Expected multipart/form-data." }, { status: 400 });
  }

  const { services } = await listServices();
  const service = services.find((s) => s.name === name);
  const runUrl = service?.manifest?.endpoints?.run;
  if (!service || !runUrl) {
    return NextResponse.json(
      { error: `No runnable service named '${name}'.` },
      { status: 404 },
    );
  }

  try {
    const upstream = await fetch(runUrl, {
      method: "POST",
      headers: { "content-type": contentType },
      body: request.body,
      // @ts-expect-error Node fetch requires duplex when streaming a ReadableStream body
      duplex: "half",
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
      { error: `Could not reach ${runUrl}: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
