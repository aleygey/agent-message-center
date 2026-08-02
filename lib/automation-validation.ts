import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions } from "@/db/schema";
import { ApiError } from "@/lib/http-api";
import { parseStoredJson } from "@/lib/message-center";

export async function validateAutomationSessions(
  sourceSessionId: string | null,
  targetSessionId: string,
): Promise<void> {
  const db = getDb();
  if (sourceSessionId) {
    const [source] = await db.select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.id, sourceSessionId)).limit(1);
    if (!source) throw new ApiError(404, "SOURCE_SESSION_NOT_FOUND", "Source session was not found");
  }
  const [target] = await db.select().from(sessions)
    .where(eq(sessions.id, targetSessionId)).limit(1);
  if (!target) throw new ApiError(404, "TARGET_SESSION_NOT_FOUND", "Target session was not found");
  const capabilities = parseStoredJson(target.capabilitiesJson);
  if (!Array.isArray(capabilities) || !capabilities.includes("intervention.enqueue_next")) {
    throw new ApiError(409, "TARGET_NOT_CONTROLLABLE", "Target session does not accept messages");
  }
}
