import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { fail, mapControlError, ok } from "@/lib/api";
import { saveAndAnalyzeSessionAttachment } from "@/lib/attachments-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Upload one file (PDF datasheet/spec, Office doc/BOM, Markdown/CSV/YAML/JSON,
 * archive, or EDA file) into the session's `<cwd>/.eda-agent/uploads/` folder,
 * automatically running bundled native Rust `anymd` extraction on PDF/Office
 * documents so every agent role can immediately inspect them via `read`.
 * Pure workspace write: never spawns Pi.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  try {
    const db = await getDb();
    const row = db.select().from(sessionsTable).where(eq(sessionsTable.id, id)).get();
    if (!row?.cwd) {
      return fail("Session not found", 404);
    }

    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return fail("Expected multipart/form-data upload", 400);
    }

    const form = await req.formData();
    const fileEntry = form.get("file");
    if (!fileEntry || typeof fileEntry === "string") {
      return fail("Missing file field in form data", 400);
    }

    const arrayBuf = await fileEntry.arrayBuffer();
    const attachment = await saveAndAnalyzeSessionAttachment(row.cwd, {
      name: fileEntry.name || "attachment",
      mimeType: fileEntry.type || "application/octet-stream",
      bytes: new Uint8Array(arrayBuf),
    });

    return ok({ attachment }, { status: 201 });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes("文件过大") ||
        err.message.includes("空文件") ||
        err.message.includes("非法附件"))
    ) {
      return fail(err.message, 400);
    }
    return mapControlError(err);
  }
}
