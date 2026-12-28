import { handleSubsessionPost } from "@/lib/eda/subsession/handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handleSubsessionPost(req);
}
