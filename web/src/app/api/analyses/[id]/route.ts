import type { NextRequest } from "next/server";
import { apiUrl } from "@/lib/ens";
import { getPrivateReport, isAnalysisId, privateResponse, privateSession } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 90;

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, ctx: Context) {
  const session = privateSession(request);
  if (!session.wallet) return session.error;
  const { id } = await ctx.params;
  if (!isAnalysisId(id)) return privateResponse({ error: "Report not found." }, 404);
  try {
    const report = await getPrivateReport(session.wallet, id);
    return report ? privateResponse(report) : privateResponse({ error: "Report not found." }, 404);
  } catch {
    return privateResponse({ error: "Could not open this report." }, 503);
  }
}

export async function POST(request: NextRequest, ctx: Context) {
  const session = privateSession(request);
  if (!session.wallet) return session.error;
  const { id } = await ctx.params;
  if (!isAnalysisId(id)) return privateResponse({ error: "Analysis not found." }, 404);
  try {
    const response = await fetch(`${apiUrl}/internal/analyses/${session.wallet}/${id}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(80_000),
      headers: { "x-invoka-internal-token": process.env.INVOKA_INTERNAL_API_SECRET! },
    });
    const result = await response.json();
    if (response.ok) return privateResponse({ ...result, result_url: `/api/analyses/${id}/result` });
    if (response.status === 404 || response.status === 422) {
      return privateResponse({ error: result.detail }, response.status);
    }
  } catch {
    // The stored upload can be used to retry the same analysis.
  }
  return privateResponse({ error: "The analyzer is temporarily unavailable. Retry this upload." }, 503);
}
