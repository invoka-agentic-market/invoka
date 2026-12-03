import type { NextRequest } from "next/server";
import { getPrivateResult, isAnalysisId, privateResponse, privateSession } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = privateSession(request);
  if (!session.wallet) return session.error;
  const { id } = await params;
  if (!isAnalysisId(id)) return privateResponse({ error: "Result not found." }, 404);
  try {
    const result = await getPrivateResult(session.wallet, id);
    if (!result || result.statusCode !== 200) return privateResponse({ error: "Result not found." }, 404);
    const headers = new Headers({
      "Content-Type": "application/json", "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (request.nextUrl.searchParams.has("download")) {
      headers.set("Content-Disposition", `attachment; filename="invoka-${id}.json"`);
    }
    return new Response(result.stream, { headers });
  } catch {
    return privateResponse({ error: "Could not open this result." }, 503);
  }
}
