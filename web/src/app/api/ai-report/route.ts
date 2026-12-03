import { NextRequest, NextResponse } from "next/server";
import { apiUrl } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Ask the API to write (or return) the AI report of a run. Signed-in users only. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!getSessionAddress(request)) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const id = request.nextUrl.searchParams.get("id") ?? "";
  if (!/^[0-9a-f]{16}$/.test(id)) {
    return NextResponse.json({ error: "Invalid report id." }, { status: 400 });
  }
  try {
    const upstream = await fetch(`${apiUrl}/reports/${id}/ai-report`, { method: "POST" });
    const body = await upstream.json().catch(() => ({ error: upstream.statusText }));
    return NextResponse.json(body, { status: upstream.status });
  } catch (err) {
    return NextResponse.json(
      { error: `Could not reach the API: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
