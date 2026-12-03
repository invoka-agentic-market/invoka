import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  const baseUrl = (process.env.API_URL || "http://localhost:8000").replace(
    /\/+$/,
    ""
  );

  try {
    const res = await fetch(`${baseUrl}/healthcheck`, { cache: "no-store" });
    if (!res.ok) {
      return NextResponse.json(
        { ok: false, apiUrl: baseUrl, status: res.status },
        { status: 502 }
      );
    }
    const data = await res.json();
    return NextResponse.json({ ok: true, apiUrl: baseUrl, backend: data });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        apiUrl: baseUrl,
        error: err instanceof Error ? err.message : "Unreachable",
      },
      { status: 502 }
    );
  }
}
