import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import {
  ApiError,
  integerValue,
  ok,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import {
  AGENT_INSTANCE_RUNTIME_STATES,
  DEFAULT_LEASE_SECONDS,
  runnerView,
} from "@/lib/message-center";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const connectionId = requiredString(body, "connection_id", { max: 128 });
    const leaseSeconds = integerValue(body, "lease_ttl_seconds", DEFAULT_LEASE_SECONDS, {
      min: 5,
      max: 300,
    });
    const db = getDb();
    const [existing] = await db.select().from(runners).where(eq(runners.id, id)).limit(1);
    if (!existing) throw new ApiError(404, "RUNNER_NOT_FOUND", "Runner was not found");
    if (existing.connectionId !== connectionId) {
      throw new ApiError(409, "RUNNER_CONNECTION_REPLACED", "Runner connection is no longer current");
    }
    const now = Date.now();
    const [runner] = await db
      .update(runners)
      .set({
        status: "online",
        lastHeartbeatAt: now,
        leaseExpiresAt: now + leaseSeconds * 1000,
        updatedAt: now,
      })
      .where(and(eq(runners.id, id), eq(runners.connectionId, connectionId)))
      .returning();

    const instanceReports = Array.isArray(body.instances) ? body.instances : [];
    for (const report of instanceReports.slice(0, 500)) {
      if (!report || typeof report !== "object" || Array.isArray(report)) continue;
      const record = report as Record<string, unknown>;
      const instanceId = typeof record.id === "string" ? record.id.trim() : "";
      const runtimeState = typeof record.runtime_state === "string" ? record.runtime_state : "";
      if (!instanceId || !AGENT_INSTANCE_RUNTIME_STATES.includes(
        runtimeState as (typeof AGENT_INSTANCE_RUNTIME_STATES)[number],
      )) continue;
      const adapterId = typeof record.adapter_id === "string" && record.adapter_id.trim()
        ? record.adapter_id.trim()
        : null;
      const error = typeof record.error === "string" && record.error.trim()
        ? record.error.trim().slice(0, 2_000)
        : null;
      await db
        .update(agentInstances)
        .set({
          runtimeState,
          adapterId,
          lastError: error,
          ...(runtimeState === "running" ? { startedAt: now } : {}),
          ...(runtimeState === "stopped" ? { stoppedAt: now } : {}),
          updatedAt: now,
        })
        .where(and(eq(agentInstances.id, instanceId), eq(agentInstances.runnerId, id)));
    }

    return ok({
      runner: runnerView(runner),
      next_heartbeat_in_seconds: Math.max(5, Math.floor(leaseSeconds / 3)),
    });
  });
}
