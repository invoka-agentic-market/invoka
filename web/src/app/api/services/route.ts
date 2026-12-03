import { NextResponse } from "next/server";
import { listServices } from "@/lib/ens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await listServices());
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not list services." },
      { status: 502 },
    );
  }
}
