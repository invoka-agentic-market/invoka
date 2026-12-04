import { NextRequest, NextResponse } from "next/server";
import { apiUrl } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The signed-in user's past analyses (and, with ?id=, one of them with its result). */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = getSessionAddress(request);
  if (!user) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const id = request.nextUrl.searchParams.get("id");
  try {
    if (!id) {
      const res = await fetch(`${apiUrl}/users/${user}/reports`, { cache: "no-store" });
      return NextResponse.json(await res.json(), { status: res.status });
    }
    if (!/^[0-9a-f]{16}$/.test(id)) return NextResponse.json({ error: "Invalid report id." }, { status: 400 });
    const report = await (await fetch(`${apiUrl}/reports/${id}`, { cache: "no-store" })).json();
    const owner = (report.user || report.payment?.from || "").toLowerCase();
    if (owner !== user) return NextResponse.json({ error: "Not your analysis." }, { status: 403 });
    const [result, ai] = await Promise.all([
      fetch(`${apiUrl}/reports/${id}/result`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch(`${apiUrl}/reports/${id}/ai-report`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    return NextResponse.json({ report, result, ai });
  } catch (err) {
    return NextResponse.json(
      { error: `Could not reach the API: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
