import type { NextRequest } from "next/server";
import { listPrivateReports, prepareUpload, privateResponse, privateSession, uploadInput } from "@/lib/private-analyses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = privateSession(request);
  if (!session.wallet) return session.error;
  try {
    return privateResponse({ reports: await listPrivateReports(session.wallet) });
  } catch {
    return privateResponse({ error: "Could not load your saved reports." }, 503);
  }
}

export async function POST(request: NextRequest) {
  const session = privateSession(request);
  if (!session.wallet) return session.error;
  const input = uploadInput(await request.json().catch(() => null));
  if (!input) return privateResponse({ error: "Choose one mzML or mzML.gz file up to 24 MiB." }, 400);
  try {
    const upload = await prepareUpload(session.wallet, input);
    if (!upload) return privateResponse({ error: "This wallet has reached its five uploads for today (UTC)." }, 429);
    return privateResponse(upload, 201);
  } catch (error) {
    console.error("Could not prepare private sample upload", error instanceof Error ? error.name : "UnknownError");
    return privateResponse({ error: "Could not prepare private storage for this upload." }, 503);
  }
}
