import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { automations } from "@/db/schema";
import { validateAutomationSessions } from "@/lib/automation-validation";
import {
  ApiError,
  booleanValue,
  integerValue,
  ok,
  optionalString,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { automationView } from "@/lib/message-center";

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
    const targetSessionId = body.target_session_id === undefined
      ? existing.targetSessionId
      : requiredString(body, "target_session_id", { max: 128 });
    const messageTemplate = body.message_template === undefined
      ? existing.messageTemplate
      : requiredString(body, "message_template", { max: 65_536 });
    if (new TextEncoder().encode(messageTemplate).byteLength > 65_536) {
      throw new ApiError(413, "TEMPLATE_TOO_LARGE", "message_template exceeds 65,536 UTF-8 bytes");
    }
    const maxHops = body.max_hops === undefined
      ? existing.maxHops
      : integerValue(body, "max_hops", 3, { min: 1, max: 20 });
    await validateAutomationSessions(sourceSessionId, targetSessionId);
    const [row] = await db.update(automations).set({
      name,
      enabled,
      eventType,
      sourceSessionId,
      targetSessionId,
      messageTemplate,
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
