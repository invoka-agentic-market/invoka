import { NextResponse } from "next/server";
import { generateSiweNonce } from "viem/siwe";
import { NONCE_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

/** A one-time nonce for the sign-in message, also kept in a short-lived cookie. */
export async function GET(): Promise<NextResponse> {
  const nonce = generateSiweNonce();
  const res = NextResponse.json({ nonce });
  res.cookies.set(NONCE_COOKIE, nonce, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 600 });
  return res;
}
