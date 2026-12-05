import { NextRequest, NextResponse } from "next/server";
import { getSessionAddress } from "@/lib/session";
import { apiGet, ownedReport } from "@/lib/run-reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The signed-in user's past analyses (and, with ?id=, one of them with its result). */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const user = getSessionAddress(request);
  if (!user) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const id = request.nextUrl.searchParams.get("id");
  try {
    if (!id) {
      const res = await apiGet(`/users/${user}/reports`);
      return NextResponse.json(await res.json(), { status: res.status, headers: { "Cache-Control": "private, no-store" } });
    }
    if (!/^[0-9a-f]{16}$/.test(id)) return NextResponse.json({ error: "Invalid report id." }, { status: 400 });
    const report = await ownedReport(id, user);
    if (!report) return NextResponse.json({ error: "Not your analysis." }, { status: 403 });
    const [result, ai] = await Promise.all([
      apiGet(`/reports/${id}/result`).then((r) => (r.ok ? r.json() : null)),
      apiGet(`/reports/${id}/ai-report`).then((r) => (r.ok ? r.json() : null)),
    ]);
    return NextResponse.json({ report, result, ai }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return NextResponse.json(
      { error: `Could not reach the API: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
