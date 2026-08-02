import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import {
  ApiError,
  enumValue,
  ok,
  optionalString,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { AGENT_INSTANCE_RUNTIME_STATES, agentInstanceView } from "@/lib/message-center";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const runnerId = requiredString(body, "runner_id", { max: 128 });
    const connectionId = requiredString(body, "connection_id", { max: 128 });
    const runtimeState = enumValue(body, "runtime_state", AGENT_INSTANCE_RUNTIME_STATES);
    const adapterId = optionalString(body, "adapter_id", { max: 128 });
    const error = optionalString(body, "error", { max: 2_000 });
    const db = getDb();
    const [runner] = await db.select().from(runners).where(eq(runners.id, runnerId)).limit(1);
    if (!runner) throw new ApiError(404, "RUNNER_NOT_FOUND", "Runner was not found");
    if (runner.connectionId !== connectionId) {
      throw new ApiError(409, "RUNNER_CONNECTION_REPLACED", "Runner connection is no longer current");
    }
    const [existing] = await db
      .select()
      .from(agentInstances)
      .where(and(eq(agentInstances.id, id), eq(agentInstances.runnerId, runnerId)))
      .limit(1);
    if (!existing) throw new ApiError(404, "AGENT_INSTANCE_NOT_FOUND", "Agent instance was not found");
    const now = Date.now();
    const [row] = await db
      .update(agentInstances)
      .set({
        runtimeState,
        adapterId,
        lastError: error,
        ...(runtimeState === "running" ? { startedAt: now } : {}),
        ...(runtimeState === "stopped" ? { stoppedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(agentInstances.id, id))
      .returning();
    return ok({ agent_instance: agentInstanceView(row, runner.leaseExpiresAt > now) });
  });
}
