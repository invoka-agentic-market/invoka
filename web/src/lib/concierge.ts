/**
 * Client for the buyer agent service (ens/src/concierge.ts). Server-side only.
 *
 * The agent holds its own key and pays services with x402. The web app holds
 * no key: it only asks the agent to run a service for the signed-in user.
 */
const CONCIERGE_URL = (process.env.CONCIERGE_URL || "http://127.0.0.1:8020").replace(/\/+$/, "");
const CONCIERGE_SECRET = process.env.CONCIERGE_SECRET || "";

export const conciergeConfigured = Boolean(CONCIERGE_SECRET);

export function conciergeFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${CONCIERGE_SECRET}`);
  return fetch(`${CONCIERGE_URL}${path}`, { ...init, headers, cache: "no-store" });
}
