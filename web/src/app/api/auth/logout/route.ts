import { NextResponse } from "next/server";
import { clearSession } from "@/lib/session";

export async function POST(): Promise<NextResponse> {
  const res = NextResponse.json({ ok: true });
  clearSession(res);
  return res;
}
