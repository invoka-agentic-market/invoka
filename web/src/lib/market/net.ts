/**
 * Calls to sellers' endpoints. Server-only. A seller's URL is untrusted, so the server only fetches
 * public https hosts (no private, loopback or metadata addresses, checked after DNS), never follows
 * redirects, times out, and reads at most 1 MB of the answer.
 */
import { lookup } from "node:dns/promises";
import { isPrivateIp, urlProblem, type X402Required } from "@/lib/market/listing";

/** Local development only (ignored on Vercel): allow http://localhost endpoints, e.g. the example seller. */
export const allowLocal = () => process.env.MARKET_ALLOW_LOCAL === "1" && process.env.VERCEL !== "1";

const MAX_BYTES = 1_000_000;

export async function guardedFetch(url: string, init: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const problem = urlProblem(url, "endpoint URL", allowLocal());
  if (problem) throw new Error(problem);
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const local = allowLocal() && (host === "localhost" || host === "127.0.0.1");
  if (!local) {
    const addresses = await lookup(host, { all: true }).catch(() => []);
    if (addresses.length === 0) throw new Error(`Could not resolve ${host}.`);
    if (addresses.some((a) => isPrivateIp(a.address))) throw new Error(`${host} resolves to a private address.`);
  }
  return fetch(url, { ...init, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
}

/** The body as text, at most 1 MB. */
export async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("The service answered with more than 1 MB.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function decodeRequired(header: string | null): X402Required | null {
  if (!header) return null;
  try {
    return JSON.parse(Buffer.from(header, "base64").toString()) as X402Required;
  } catch {
    return null;
  }
}

/**
 * Call the endpoint without paying, as the buyer agent will: POST {"input": ...}.
 * Returns the HTTP status and the decoded PAYMENT-REQUIRED (null when missing or unreadable).
 */
export async function probeEndpoint(endpoint: string, input: unknown = ""): Promise<{ status: number; required: X402Required | null }> {
  const res = await guardedFetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ input }),
  }, 10_000);
  const text = await readCapped(res).catch(() => "");
  let required = decodeRequired(res.headers.get("PAYMENT-REQUIRED"));
  // Some x402 servers put the requirements only in the body: accept that too.
  if (!required && res.status === 402) {
    try {
      const body = JSON.parse(text) as X402Required;
      if (body && Array.isArray(body.accepts)) required = body;
    } catch {
      // keep null
    }
  }
  return { status: res.status, required };
}
