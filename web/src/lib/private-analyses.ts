import { get, list, put } from "@vercel/blob";
import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client";
import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionAddress } from "@/lib/session";

const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;
const DAILY_UPLOADS = 5;
const MAX_TIMESTAMP = 9_999_999_999_999;
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const READ_OPTIONS = { access: "private", token: BLOB_TOKEN } as const;
const PATH_OPTIONS = { ...READ_OPTIONS, cacheControlMaxAge: 60 } as const;
const ENVIRONMENT = process.env.VERCEL_ENV === "production" ? "production" : "preview";

export const privateAnalysesAvailable = Boolean(
  BLOB_TOKEN && process.env.INVOKA_INTERNAL_API_SECRET && process.env.SESSION_SECRET,
);

export interface PrivateReport {
  id: string;
  service: string;
  created_at: string;
  code_sha256: string;
  inputs: { name: string; sha256: string; bytes: number }[];
  result_sha256: string;
  result_url: string;
  summary: {
    samples: { filename: string; total_scans: number; peak_count: number }[];
    top_peaks: { peak_number: number; rt_minutes: number; area_percent: number }[];
  };
}

export function privateSession(request: NextRequest) {
  if (!privateAnalysesAvailable) {
    return { error: NextResponse.json({ error: "Private sample analysis is unavailable." }, { status: 503 }) };
  }
  const wallet = getSessionAddress(request);
  return wallet && /^0x[0-9a-f]{40}$/.test(wallet)
    ? { wallet }
    : { error: NextResponse.json({ error: "Connect and sign in with your wallet." }, { status: 401 }) };
}

export const isAnalysisId = (value: string) => /^[0-9]{13}[0-9a-f]{20}$/.test(value);
const walletPrefix = (wallet: string) => `invoka-private/${ENVIRONMENT}/${wallet}`;

export function privateResponse(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export function uploadInput(data: unknown) {
  if (!data || typeof data !== "object" || !("name" in data) || !("size" in data)) return null;
  if (typeof data.name !== "string" || typeof data.size !== "number" || !Number.isSafeInteger(data.size)) return null;
  const name = data.name.trim();
  if (name.length > 180 || /[\x00-\x1f\x7f/\\]/.test(name) || !/\.mzml(\.gz)?$/i.test(name)) return null;
  if (data.size <= 0 || data.size > MAX_UPLOAD_BYTES) return null;
  return { name, size: data.size };
}

export async function prepareUpload(wallet: string, sample: { name: string; size: number }) {
  const root = walletPrefix(wallet);
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const quota = `${root}/quota/${day}/`;
  const used = await list({ prefix: quota, limit: DAILY_UPLOADS, token: BLOB_TOKEN });
  if (used.blobs.length >= DAILY_UPLOADS) return null;
  // Reserve a slot using immutable paths, including when two tabs request a token.
  const usedPaths = new Set(used.blobs.map((entry) => entry.pathname));
  let reserved = false;
  for (let slot = 1; slot <= DAILY_UPLOADS && !reserved; slot++) {
    const pathname = `${quota}${slot}`;
    if (usedPaths.has(pathname)) continue;
    try {
      await put(pathname, "1", { ...PATH_OPTIONS, ttlDays: 2 });
      reserved = true;
    } catch (error) {
      const alreadyExists = error instanceof Error && /already exists|precondition/i.test(error.message);
      if (!alreadyExists) throw error;
    }
  }
  if (!reserved) return null;

  // Blob's path listing sorts newest jobs first through the reversed timestamp.
  const id = `${String(MAX_TIMESTAMP - now).padStart(13, "0")}${randomBytes(10).toString("hex")}`;
  const compressed = sample.name.toLowerCase().endsWith(".gz");
  const pathname = `${root}/uploads/${id}.${compressed ? "mzML.gz" : "mzML"}`;
  const token = await generateClientTokenFromReadWriteToken({
    token: BLOB_TOKEN, pathname, maximumSizeInBytes: sample.size,
    allowedContentTypes: ["application/octet-stream"],
    addRandomSuffix: false, allowOverwrite: false, validUntil: now + 10 * 60 * 1000,
    ttlDays: 7, cacheControlMaxAge: 60,
  });
  await put(`${root}/jobs/${id}.json`, JSON.stringify(sample), {
    ...PATH_OPTIONS, ttlDays: 7, contentType: "application/json",
  });
  return { id, pathname, token };
}

export async function getPrivateReport(wallet: string, id: string): Promise<PrivateReport | null> {
  const found = await get(`${walletPrefix(wallet)}/reports/${id}.json`, READ_OPTIONS);
  if (!found || found.statusCode !== 200) return null;
  return { ...await new Response(found.stream).json(), result_url: `/api/analyses/${id}/result` };
}

export async function listPrivateReports(wallet: string) {
  const result = await list({ prefix: `${walletPrefix(wallet)}/reports/`, limit: 20, token: BLOB_TOKEN });
  const ids = result.blobs.map((item) => item.pathname.split("/").at(-1)?.replace(/\.json$/, "") ?? "");
  return (await Promise.all(ids.filter(isAnalysisId).map((id) => getPrivateReport(wallet, id))))
    .filter((report): report is PrivateReport => Boolean(report))
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

export async function getPrivateResult(wallet: string, id: string) {
  return get(`${walletPrefix(wallet)}/results/${id}.json`, READ_OPTIONS);
}
