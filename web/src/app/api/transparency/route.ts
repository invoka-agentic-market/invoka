import { NextResponse } from "next/server";
import { getSponsorPlan } from "@/lib/sponsor-plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The data behind /transparency, read live from Ethereum Sepolia and Base Sepolia (same as /api/sponsors). */
export async function GET() {
  return NextResponse.json(await getSponsorPlan());
}
