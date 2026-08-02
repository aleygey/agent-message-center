import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, sessions } from "@/db/schema";
import { ApiError } from "@/lib/http-api";
import { parseStoredJson } from "@/lib/message-center";

export async function validateAutomationTarget({
  sourceSessionId,
  targetSessionId,
  targetAgentInstanceId,
  sessionPolicy,
}: {
  sourceSessionId: string | null;
  targetSessionId: string | null;
  targetAgentInstanceId: string | null;
  sessionPolicy: string;
}): Promise<void> {
  const db = getDb();
  if (sourceSessionId) {
    const [source] = await db.select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.id, sourceSessionId)).limit(1);
    if (!source) throw new ApiError(404, "SOURCE_SESSION_NOT_FOUND", "Source session was not found");
  }
  if (Boolean(targetSessionId) === Boolean(targetAgentInstanceId)) {
    throw new ApiError(
      400,
      "AUTOMATION_TARGET_REQUIRED",
      "Exactly one of target_session_id or target_agent_instance_id is required",
    );
  }
  if (targetSessionId) {
    const [target] = await db.select().from(sessions)
      .where(eq(sessions.id, targetSessionId)).limit(1);
    if (!target) throw new ApiError(404, "TARGET_SESSION_NOT_FOUND", "Target session was not found");
    const capabilities = parseStoredJson(target.capabilitiesJson);
    if (!Array.isArray(capabilities) || !capabilities.includes("intervention.enqueue_next")) {
      throw new ApiError(409, "TARGET_NOT_CONTROLLABLE", "Target session does not accept messages");
    }
    return;
  }
  const [instance] = await db.select().from(agentInstances)
    .where(eq(agentInstances.id, targetAgentInstanceId!)).limit(1);
  if (!instance) {
    throw new ApiError(404, "TARGET_AGENT_INSTANCE_NOT_FOUND", "Target Agent instance was not found");
  }
  if (sessionPolicy === "reuse_or_create" && instance.mode !== "managed") {
    throw new ApiError(
      409,
      "SESSION_CREATION_UNSUPPORTED",
      "reuse_or_create requires a managed Agent instance",
    );
  }
}

/** Backward-compatible helper for callers that still validate a Session-only rule. */
export async function validateAutomationSessions(
  sourceSessionId: string | null,
  targetSessionId: string,
): Promise<void> {
  return validateAutomationTarget({
    sourceSessionId,
    targetSessionId,
    targetAgentInstanceId: null,
    sessionPolicy: "reuse_only",
  });
}
