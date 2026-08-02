import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { adapters, sessions } from "@/db/schema";
import {
  ApiError,
  enumValue,
  integerValue,
  objectValue,
  ok,
  optionalInteger,
  optionalString,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { DEFAULT_LEASE_SECONDS, SESSION_STATES, adapterView } from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const leaseSeconds = integerValue(body, "lease_ttl_seconds", DEFAULT_LEASE_SECONDS, {
      min: 5,
      max: 300,
    });
    const connectionId = requiredString(body, "connection_id", { max: 128 });
    const sessionUpdates = body.sessions ?? [];
    if (!Array.isArray(sessionUpdates)) {
      throw new ApiError(400, "VALIDATION_ERROR", "sessions must be an array");
    }
    if (sessionUpdates.length > 500) {
      throw new ApiError(400, "VALIDATION_ERROR", "sessions must contain at most 500 entries");
    }

    const db = getDb();
    const [existing] = await db.select().from(adapters).where(eq(adapters.id, id)).limit(1);
    if (!existing) throw new ApiError(404, "ADAPTER_NOT_FOUND", "Adapter was not found");
    if (!existing.connectionId || connectionId !== existing.connectionId) {
      throw new ApiError(409, "STALE_CONNECTION", "connection_id does not match the active adapter connection");
    }

    const now = Date.now();
    const leaseExpiresAt = now + leaseSeconds * 1000;
    const [adapter] = await db
      .update(adapters)
      .set({
        status: "online",
        lastHeartbeatAt: now,
        leaseExpiresAt,
        updatedAt: now,
      })
      .where(eq(adapters.id, id))
      .returning();

    let sessionsUpdated = 0;
    for (let index = 0; index < sessionUpdates.length; index += 1) {
      const update = objectValue(sessionUpdates[index], `sessions[${index}]`);
      const sessionId = optionalString(update, "session_id", { max: 128 });
      if (!sessionId) {
        throw new ApiError(400, "VALIDATION_ERROR", `sessions[${index}].session_id is required`);
      }
      const state = enumValue(update, "state", SESSION_STATES);
      const currentRunId = optionalString(update, "current_run_id", { max: 256 });
      const lastSequence = optionalInteger(update, "last_sequence", { min: 0 });
      const owned = await db
        .update(sessions)
        .set({
          lastSeenAt: now,
          leaseExpiresAt,
          updatedAt: now,
          ...(lastSequence === null ? { state, currentRunId } : {}),
        })
        .where(and(eq(sessions.id, sessionId), eq(sessions.adapterId, id)))
        .returning({ id: sessions.id });
      if (!owned.length) {
        throw new ApiError(
          404,
          "SESSION_NOT_FOUND",
          `Session ${sessionId} is not registered to adapter ${id}`,
        );
      }
      if (lastSequence !== null) {
        await db
          .update(sessions)
          .set({
            state,
            currentRunId,
            lastSequence: sql`max(${sessions.lastSequence}, ${lastSequence})`,
          })
          .where(
            and(
              eq(sessions.id, sessionId),
              eq(sessions.adapterId, id),
              sql`${sessions.lastSequence} <= ${lastSequence}`,
            ),
          );
      }
      sessionsUpdated += 1;
    }

    return ok({
      adapter: adapterView(adapter),
      sessions_updated: sessionsUpdated,
      next_heartbeat_in_seconds: Math.max(5, Math.floor(leaseSeconds / 3)),
    });
  });
}
