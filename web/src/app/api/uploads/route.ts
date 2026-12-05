import { issueSignedToken } from "@vercel/blob";
import { handleUploadPresigned, type HandleUploadPresignedBody } from "@vercel/blob/client";
import { NextRequest, NextResponse } from "next/server";
import { blobUploads } from "@/lib/ens";
import { getSessionAddress } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Largest file a signed-in user may upload for a run: .mzML runs, or a dose-response table. */
const MAX_MZML_BYTES = 100 * 1024 * 1024;
const MAX_TABLE_BYTES = 10 * 1024 * 1024;
const MZML = /\.mzml(\.gz)?$/i;
const TABLE = /\.(csv|tsv|txt|tab|xlsx|xlsm)$/i;
const ENVIRONMENT = process.env.VERCEL_ENV === "production" ? "production" : "preview";

/**
 * Hosted app: lets the signed-in user's browser upload an .mzML file or a table straight to
 * private Blob storage (Vercel caps request bodies at ~4.5 MB). Each permission is
 * for one pathname inside the user's own folder, for ten minutes, put-only.
 * The API later checks that a run only reads the uploads of the user it runs for.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!blobUploads) return NextResponse.json({ error: "Uploads are not configured." }, { status: 503 });
  const wallet = getSessionAddress(request);
  if (!wallet) return NextResponse.json({ error: "Sign in with your wallet first." }, { status: 401 });
  const folder = new RegExp(`^invoka-uploads/${ENVIRONMENT}/${wallet}/[0-9a-f]{32}/[A-Za-z0-9._-]{1,180}$`);
  try {
    const body = (await request.json()) as HandleUploadPresignedBody;
    const result = await handleUploadPresigned({
      body,
      request,
      getSignedToken: async (pathname) => {
        if (!folder.test(pathname) || !(MZML.test(pathname) || TABLE.test(pathname))) {
          throw new Error("You can only upload .mzML, .mzML.gz, CSV, TSV or Excel (.xlsx) files to your own folder.");
        }
        const maxBytes = TABLE.test(pathname) ? MAX_TABLE_BYTES : MAX_MZML_BYTES;
        const validUntil = Date.now() + 10 * 60 * 1000;
        const token = await issueSignedToken({
          pathname,
          operations: ["put"],
          validUntil,
          maximumSizeInBytes: maxBytes,
        });
        return {
          token,
          urlOptions: {
            validUntil,
            maximumSizeInBytes: maxBytes,
            allowOverwrite: false,
            addRandomSuffix: false,
            ttlDays: 7,
          },
        };
      },
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Upload refused." }, { status: 400 });
  }
}
