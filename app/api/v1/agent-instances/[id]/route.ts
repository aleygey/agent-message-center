import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentInstances, runners } from "@/db/schema";
import {
  ApiError,
  enumValue,
  jsonObjectField,
  ok,
  optionalString,
  readJsonObject,
  stableJson,
  withApi,
} from "@/lib/http-api";
import {
  AGENT_INSTANCE_DESIRED_STATES,
  AGENT_INSTANCE_MODES,
  SESSION_DISCOVERY_POLICIES,
  agentInstanceView,
} from "@/lib/message-center";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [row] = await db.select().from(agentInstances).where(eq(agentInstances.id, id)).limit(1);
    if (!row) throw new ApiError(404, "AGENT_INSTANCE_NOT_FOUND", "Agent instance was not found");
    const [runner] = await db.select().from(runners).where(eq(runners.id, row.runnerId)).limit(1);
    return ok({ agent_instance: agentInstanceView(row, Boolean(runner && runner.leaseExpiresAt > Date.now())) });
  });
}

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const db = getDb();
    const [existing] = await db.select().from(agentInstances).where(eq(agentInstances.id, id)).limit(1);
    if (!existing) throw new ApiError(404, "AGENT_INSTANCE_NOT_FOUND", "Agent instance was not found");
    const now = Date.now();
    const desiredState = body.desired_state === undefined
      ? existing.desiredState
      : enumValue(body, "desired_state", AGENT_INSTANCE_DESIRED_STATES);
    const mode = body.mode === undefined
      ? existing.mode
      : enumValue(body, "mode", AGENT_INSTANCE_MODES);
    const discoveryPolicy = body.discovery_policy === undefined
      ? existing.discoveryPolicy
      : enumValue(body, "discovery_policy", SESSION_DISCOVERY_POLICIES);
    const name = optionalString(body, "name", { max: 160 }) ?? existing.name;
    const workspace = optionalString(body, "workspace", { max: 1_024 }) ?? existing.workspace;
    const configJson = body.config === undefined
      ? existing.configJson
      : stableJson(jsonObjectField(body, "config"));
    const [row] = await db
      .update(agentInstances)
      .set({
        name,
        workspace,
        mode,
        discoveryPolicy,
        desiredState,
        configJson,
        runtimeState:
          desiredState === existing.desiredState
            ? existing.runtimeState
            : desiredState === "running"
              ? "pending"
              : "stopping",
        lastError: desiredState === "running" ? null : existing.lastError,
        updatedAt: now,
      })
      .where(eq(agentInstances.id, id))
      .returning();
    const [runner] = await db.select().from(runners).where(eq(runners.id, row.runnerId)).limit(1);
    return ok({ agent_instance: agentInstanceView(row, Boolean(runner && runner.leaseExpiresAt > now)) });
  });
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const db = getDb();
    const [existing] = await db.select().from(agentInstances).where(eq(agentInstances.id, id)).limit(1);
    if (!existing) throw new ApiError(404, "AGENT_INSTANCE_NOT_FOUND", "Agent instance was not found");
    if (!["stopped", "error", "offline"].includes(existing.runtimeState)) {
      throw new ApiError(409, "AGENT_INSTANCE_RUNNING", "Stop the Agent instance before deleting it");
    }
    await db.delete(agentInstances).where(and(eq(agentInstances.id, id), eq(agentInstances.runnerId, existing.runnerId)));
    return ok({ deleted: true, id });
  });
}
