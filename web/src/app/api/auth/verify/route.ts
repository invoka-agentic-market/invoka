import { NextRequest, NextResponse } from "next/server";
import { createPublicClient, http, verifyMessage, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { NONCE_COOKIE, setSession } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const client = createPublicClient({
  chain: sepolia,
  transport: http(process.env.RPC_URL || undefined, { timeout: 4500, retryCount: 0 }),
});

/** Check a signed Sign-In with Ethereum message and start a session. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const { message, signature } = (await req.json()) as { message?: string; signature?: Hex };
  const nonce = req.cookies.get(NONCE_COOKIE)?.value;
  if (!message || !signature || !nonce) {
    return NextResponse.json({ error: "Missing message, signature or nonce." }, { status: 400 });
  }
  const fields = parseSiweMessage(message);
  const host = req.headers.get("host") ?? "";
  if (!host || !fields.address || fields.chainId !== sepolia.id ||
    !validateSiweMessage({ message: fields, nonce, domain: host })) {
    return NextResponse.json({ error: "Invalid sign-in message." }, { status: 401 });
  }
  // Recover regular wallet signatures locally before attempting contract verification.
  const regularWallet = await verifyMessage({ address: fields.address, message, signature }).catch(() => false);
  const valid = regularWallet ||
    await client.verifySiweMessage({ message, signature, nonce, domain: host }).catch(() => false);
  if (!valid) {
    return NextResponse.json({ error: "Invalid sign-in signature." }, { status: 401 });
  }
  const res = NextResponse.json({ address: fields.address });
  res.cookies.delete(NONCE_COOKIE);
  setSession(res, fields.address);
  return res;
}
