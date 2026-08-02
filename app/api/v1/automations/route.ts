import { desc } from "drizzle-orm";
import { getDb } from "@/db";
import { automations } from "@/db/schema";
import { validateAutomationSessions } from "@/lib/automation-validation";
import {
  ApiError,
  booleanValue,
  created,
  integerValue,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  withApi,
} from "@/lib/http-api";
import { automationView } from "@/lib/message-center";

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
    const targetSessionId = requiredString(body, "target_session_id", { max: 128 });
    const messageTemplate = requiredString(body, "message_template", { max: 65_536 });
    if (new TextEncoder().encode(messageTemplate).byteLength > 65_536) {
      throw new ApiError(413, "TEMPLATE_TOO_LARGE", "message_template exceeds 65,536 UTF-8 bytes");
    }
    const maxHops = integerValue(body, "max_hops", 3, { min: 1, max: 20 });
    await validateAutomationSessions(sourceSessionId, targetSessionId);
    const now = Date.now();
    const [row] = await getDb().insert(automations).values({
      id: makeId("aut"),
      name,
      enabled,
      eventType,
      sourceSessionId,
      targetSessionId,
      messageTemplate,
      maxHops,
      lastTriggeredAt: null,
      createdAt: now,
      updatedAt: now,
    }).returning();
    return created({ automation: automationView(row) });
  });
}
