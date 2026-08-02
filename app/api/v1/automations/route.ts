import { desc } from "drizzle-orm";
import { getDb } from "@/db";
import { automations } from "@/db/schema";
import { validateAutomationTarget } from "@/lib/automation-validation";
import {
  ApiError,
  booleanValue,
  created,
  enumValue,
  integerValue,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { AUTOMATION_SESSION_POLICIES, automationView } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 500 });
    const rows = await getDb().select().from(automations)
      .orderBy(desc(automations.updatedAt)).limit(limit);
    return ok({ automations: rows.map(automationView) });
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const name = requiredString(body, "name", { max: 160 });
    const enabled = booleanValue(body, "enabled", true);
    const eventType = requiredString(body, "event_type", {
      max: 160,
      pattern: /^[a-zA-Z][a-zA-Z0-9_.-]*$/u,
    });
    const sourceSessionId = optionalString(body, "source_session_id", { max: 128 });
    const sourcePrefix = optionalString(body, "source_prefix", { max: 512 });
    const subjectPrefix = optionalString(body, "subject_prefix", { max: 512 });
    const targetSessionId = optionalString(body, "target_session_id", { max: 128 });
    const targetAgentInstanceId = optionalString(body, "target_agent_instance_id", { max: 128 });
    const sessionPolicy = enumValue(
      body,
      "session_policy",
      AUTOMATION_SESSION_POLICIES,
      targetAgentInstanceId ? "reuse_or_create" : "reuse_only",
    );
    const messageTemplate = requiredString(body, "message_template", { max: 65_536 });
    if (new TextEncoder().encode(messageTemplate).byteLength > 65_536) {
      throw new ApiError(413, "TEMPLATE_TOO_LARGE", "message_template exceeds 65,536 UTF-8 bytes");
    }
    const coalesceKeyTemplate = optionalString(body, "coalesce_key_template", { max: 1_024 });
    const coalesceTtlSeconds = integerValue(
      body,
      "coalesce_ttl_seconds",
      coalesceKeyTemplate ? 300 : 0,
      { min: 0, max: 2_592_000 },
    );
    if (!coalesceKeyTemplate && coalesceTtlSeconds !== 0) {
      throw new ApiError(400, "VALIDATION_ERROR", "coalesce_ttl_seconds requires coalesce_key_template");
    }
    const deliveryTtlSeconds = integerValue(
      body,
      "delivery_ttl_seconds",
      86_400,
      { min: 1, max: 2_592_000 },
    );
    const maxHops = integerValue(body, "max_hops", 3, { min: 1, max: 20 });
    await validateAutomationTarget({
      sourceSessionId,
      targetSessionId,
      targetAgentInstanceId,
      sessionPolicy,
    });
    const now = Date.now();
    const [row] = await getDb().insert(automations).values({
      id: makeId("aut"),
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
      lastTriggeredAt: null,
      createdAt: now,
      updatedAt: now,
    }).returning();
    return created({ automation: automationView(row) });
  });
}
