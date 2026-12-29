import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  readAskUserAfkSettings,
  writeAskUserAfkSettings,
} from "@/lib/control/afkSettings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = await getDb();
    const settings = readAskUserAfkSettings(db);
    return ok(settings);
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<{ enabled?: unknown; timeoutSec?: unknown }>(req);
    const db = await getDb();
    const next = writeAskUserAfkSettings(db, body);
    control.sessions.syncAfkSettings(next);
    return ok(next);
  } catch (err) {
    return mapControlError(err);
  }
}
