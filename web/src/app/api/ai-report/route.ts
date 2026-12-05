import { NextRequest, NextResponse } from "next/server";
import { apiUrl, demoOnly } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";
import { ownedReport } from "@/lib/run-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Ask the API to write (or return) the AI report of a run, with the chosen model. Signed-in users only. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const wallet = getSessionAddress(request);
  if (!wallet) {
    return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  }
  const id = request.nextUrl.searchParams.get("id") ?? "";
  if (!/^[0-9a-f]{16}$/.test(id)) {
    return NextResponse.json({ error: "Invalid report id." }, { status: 400 });
  }
  const mode = request.nextUrl.searchParams.get("mode") ?? "standard";
  if (mode !== "standard" && mode !== "deep") {
    return NextResponse.json({ error: "Choose Standard or Deep reasoning." }, { status: 400 });
  }
  try {
    // Only the run's owner may have its AI report written (and read the answer).
    if (!(await ownedReport(id, wallet))) {
      return NextResponse.json({ error: "Not your analysis." }, { status: 403 });
    }
    const token = process.env.INVOKA_INTERNAL_API_SECRET;
    if (demoOnly && !token) {
      return NextResponse.json({ error: "Hosted AI reports are not configured." }, { status: 503 });
    }
    const upstream = await fetch(`${apiUrl}/reports/${id}/ai-report?mode=${mode}`, {
      method: "POST",
      headers: token ? { "x-invoka-internal-token": token } : undefined,
      redirect: "error",
    });
    const body = await upstream.json().catch(() => ({ error: upstream.statusText }));
    return NextResponse.json(body, { status: upstream.status });
  } catch (err) {
    return NextResponse.json(
      { error: demoOnly ? "Could not reach the report service." : `Could not reach the API: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
