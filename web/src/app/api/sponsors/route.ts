import { NextResponse } from "next/server";
import { getSponsorPlan } from "@/lib/sponsor-plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Read-only plan for the fixed synthetic-sample purchase. */
export async function GET() {
  return NextResponse.json(await getSponsorPlan());
}
