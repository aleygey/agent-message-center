import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { automations } from "@/db/schema";
import { validateAutomationTarget } from "@/lib/automation-validation";
import {
  ApiError,
  booleanValue,
  enumValue,
  integerValue,
  ok,
  optionalString,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { AUTOMATION_SESSION_POLICIES, automationView } from "@/lib/message-center";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const [row] = await getDb().select().from(automations).where(eq(automations.id, id)).limit(1);
    if (!row) throw new ApiError(404, "AUTOMATION_NOT_FOUND", "Automation was not found");
    return ok({ automation: automationView(row) });
  });
}

export async function PATCH(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const db = getDb();
    const [existing] = await db.select().from(automations).where(eq(automations.id, id)).limit(1);
    if (!existing) throw new ApiError(404, "AUTOMATION_NOT_FOUND", "Automation was not found");
    const name = body.name === undefined
      ? existing.name
      : requiredString(body, "name", { max: 160 });
    const enabled = body.enabled === undefined
      ? existing.enabled
      : booleanValue(body, "enabled");
    const eventType = body.event_type === undefined
      ? existing.eventType
      : requiredString(body, "event_type", {
          max: 160,
          pattern: /^[a-zA-Z][a-zA-Z0-9_.-]*$/u,
        });
    const sourceSessionId = body.source_session_id === undefined
      ? existing.sourceSessionId
      : optionalString(body, "source_session_id", { max: 128 });
    const sourcePrefix = body.source_prefix === undefined
      ? existing.sourcePrefix
      : optionalString(body, "source_prefix", { max: 512 });
    const subjectPrefix = body.subject_prefix === undefined
      ? existing.subjectPrefix
      : optionalString(body, "subject_prefix", { max: 512 });
    const targetSessionChanged = body.target_session_id !== undefined;
    const targetAgentChanged = body.target_agent_instance_id !== undefined;
    const targetSessionId = targetSessionChanged
      ? optionalString(body, "target_session_id", { max: 128 })
      : targetAgentChanged ? null : existing.targetSessionId;
    const targetAgentInstanceId = targetAgentChanged
      ? optionalString(body, "target_agent_instance_id", { max: 128 })
      : targetSessionChanged ? null : existing.targetAgentInstanceId;
    const sessionPolicy = body.session_policy === undefined
      ? targetAgentChanged && targetAgentInstanceId ? "reuse_or_create" : existing.sessionPolicy
      : enumValue(body, "session_policy", AUTOMATION_SESSION_POLICIES);
    const messageTemplate = body.message_template === undefined
      ? existing.messageTemplate
      : requiredString(body, "message_template", { max: 65_536 });
    if (new TextEncoder().encode(messageTemplate).byteLength > 65_536) {
      throw new ApiError(413, "TEMPLATE_TOO_LARGE", "message_template exceeds 65,536 UTF-8 bytes");
    }
    const coalesceKeyTemplate = body.coalesce_key_template === undefined
      ? existing.coalesceKeyTemplate
      : optionalString(body, "coalesce_key_template", { max: 1_024 });
    const coalesceTtlSeconds = body.coalesce_ttl_seconds === undefined
      ? coalesceKeyTemplate ? existing.coalesceTtlSeconds || 300 : 0
      : integerValue(body, "coalesce_ttl_seconds", 0, { min: 0, max: 2_592_000 });
    if (!coalesceKeyTemplate && coalesceTtlSeconds !== 0) {
      throw new ApiError(400, "VALIDATION_ERROR", "coalesce_ttl_seconds requires coalesce_key_template");
    }
    const deliveryTtlSeconds = body.delivery_ttl_seconds === undefined
      ? existing.deliveryTtlSeconds
      : integerValue(body, "delivery_ttl_seconds", 86_400, { min: 1, max: 2_592_000 });
    const maxHops = body.max_hops === undefined
      ? existing.maxHops
      : integerValue(body, "max_hops", 3, { min: 1, max: 20 });
    await validateAutomationTarget({
      sourceSessionId,
      targetSessionId,
      targetAgentInstanceId,
      sessionPolicy,
    });
    const [row] = await db.update(automations).set({
      name,
      enabled,
      eventType,
      sourceSessionId,
      sourcePrefix,
      subjectPrefix,
      targetSessionId,
      targetAgentInstanceId,
      sessionPolicy,
      messageTemplate,
      coalesceKeyTemplate,
      coalesceTtlSeconds,
      deliveryTtlSeconds,
      maxHops,
      updatedAt: Date.now(),
    }).where(eq(automations.id, id)).returning();
    return ok({ automation: automationView(row) });
  });
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const [row] = await getDb().delete(automations)
      .where(eq(automations.id, id)).returning();
    if (!row) throw new ApiError(404, "AUTOMATION_NOT_FOUND", "Automation was not found");
    return ok({ deleted: true, id });
  });
}
