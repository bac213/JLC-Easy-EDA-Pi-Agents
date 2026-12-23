import { control } from "@/lib/control";
import { mapControlError } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

function parseNonNegativeInt(raw: string | null): number {
  if (!raw || !/^\d+$/.test(raw)) return -1;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

/**
 * On-demand binary delivery for one deferred message image block.
 *
 * Served as raw image bytes instead of base64 JSON so large sessions with
 * dozens of rendered schematics/PCB snapshots stay lightweight on initial load
 * and fetch individual images lazily only when a card is expanded/visible.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  try {
    const url = new URL(req.url);
    const msgIndex = parseNonNegativeInt(url.searchParams.get("msg"));
    const blockIndex = parseNonNegativeInt(url.searchParams.get("block"));
    const tsRaw = url.searchParams.get("ts");
    const ts =
      tsRaw != null && /^\d+$/.test(tsRaw) ? Number.parseInt(tsRaw, 10) : undefined;

    const img = await control.sessions.getMessageImage(id, msgIndex, blockIndex, ts);
    return new Response(Buffer.from(img.bytes), {
      status: 200,
      headers: {
        "Content-Type": img.mimeType,
        "Content-Length": String(img.bytes.byteLength),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (err) {
    return mapControlError(err);
  }
}
