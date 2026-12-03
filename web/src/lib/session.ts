/**
 * Wallet sign-in session (Sign-In with Ethereum). The session is a cookie
 * holding the address and an expiry, signed with SESSION_SECRET (HMAC-SHA256).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

export const SESSION_COOKIE = "invoka_session";
export const NONCE_COOKIE = "invoka_nonce";
const SESSION_SECONDS = 60 * 60 * 24;

// Without SESSION_SECRET, sessions only last until the server restarts.
const secret = process.env.SESSION_SECRET || randomBytes(32).toString("hex");

function sign(value: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function setSession(res: NextResponse, address: string): void {
  const payload = Buffer.from(
    JSON.stringify({ address: address.toLowerCase(), exp: Date.now() + SESSION_SECONDS * 1000 }),
  ).toString("base64url");
  res.cookies.set(SESSION_COOKIE, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
}

export function clearSession(res: NextResponse): void {
  res.cookies.delete(SESSION_COOKIE);
}

/** The signed-in wallet address, or null. */
export function getSessionAddress(req: NextRequest): `0x${string}` | null {
  const raw = req.cookies.get(SESSION_COOKIE)?.value;
  if (!raw) return null;
  const [payload, mac] = raw.split(".");
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      address: `0x${string}`;
      exp: number;
    };
    return data.exp > Date.now() ? data.address : null;
  } catch {
    return null;
  }
}
