import { and, eq, isNull, or } from "drizzle-orm";
import { getD1, getDb } from "@/db";
import {
  automations,
  deliveries,
  events,
  interventions,
  sessions,
  type EventRow,
  type ObservationRow,
} from "@/db/schema";
import { ApiError, makeId, stableJson, type JsonObject, type JsonValue } from "@/lib/http-api";
import { parseStoredJson } from "@/lib/message-center";

export type RoutedEvent = {
  id: string;
  type: string;
  source: string;
  sourceSessionId: string | null;
  data: JsonValue;
  occurredAt: number;
  interventionId: string | null;
  automation: { trace_id?: unknown; hop_count?: unknown } | null;
};

export async function routeExternalEventDirect(row: EventRow): Promise<string | null> {
  if (!row.targetSessionId) return null;
  const data = parseStoredJson(row.dataJson);
  const text = directMessageText(data);
  const result = await queueMessage({
    sessionId: row.targetSessionId,
    text,
    source: row.source,
    idempotencyKey: `event:${row.id}:direct`,
    metadata: {
      event: { id: row.id, type: row.type, source: row.source },
      automation: { trace_id: row.id, hop_count: 0 },
    },
  });
  await getDb()
    .update(events)
    .set({ status: "routed", interventionId: result.interventionId, updatedAt: Date.now() })
    .where(eq(events.id, row.id));
  return result.interventionId;
}

export async function dispatchAutomationsForObservation(row: ObservationRow): Promise<number> {
  const automation = await ancestryFromIntervention(row.interventionId);
  return dispatchAutomations({
    id: row.id,
    type: row.type,
    source: `agent://${row.adapterId}`,
    sourceSessionId: row.sessionId,
    data: parseStoredJson(row.payloadJson),
    occurredAt: row.occurredAt,
    interventionId: row.interventionId,
    automation,
  });
}

export async function dispatchAutomationsForExternalEvent(row: EventRow): Promise<number> {
  const extensions = parseStoredJson(row.extensionsJson);
  const automation = objectValue(extensions)?.automation;
  const count = await dispatchAutomations({
    id: row.id,
    type: row.type,
    source: row.source,
    sourceSessionId: null,
    data: parseStoredJson(row.dataJson),
    occurredAt: row.occurredAt,
    interventionId: row.interventionId,
    automation: objectValue(automation),
  });
  if (count > 0 && row.status !== "routed") {
    await getDb()
      .update(events)
      .set({ status: "routed", updatedAt: Date.now() })
      .where(eq(events.id, row.id));
  }
  return count;
}

async function dispatchAutomations(event: RoutedEvent): Promise<number> {
  const sourceCondition = event.sourceSessionId
    ? or(
        isNull(automations.sourceSessionId),
        eq(automations.sourceSessionId, event.sourceSessionId),
      )
    : isNull(automations.sourceSessionId);
  const rules = await getDb()
    .select()
    .from(automations)
    .where(and(
      eq(automations.enabled, true),
      eq(automations.eventType, event.type),
      sourceCondition,
    ));
  if (!rules.length) return 0;

  const currentHop = safeHop(event.automation?.hop_count);
  const traceId = typeof event.automation?.trace_id === "string" && event.automation.trace_id
    ? event.automation.trace_id
    : event.id;
  let routed = 0;
  for (const rule of rules) {
    // Observation routing remains the legacy Session-only fast path. External
    // Events use the durable worker and can resolve AgentInstance targets.
    if (!rule.targetSessionId) continue;
    const nextHop = currentHop + 1;
    if (nextHop > rule.maxHops) continue;
    const text = renderMessageTemplate(rule.messageTemplate, event);
    if (!text.trim()) continue;
    await queueMessage({
      sessionId: rule.targetSessionId,
      text,
      source: `automation:${rule.id}`,
      idempotencyKey: `automation:${rule.id}:${event.id}`,
      metadata: {
        event: { id: event.id, type: event.type, source: event.source },
        automation: {
          id: rule.id,
          trace_id: traceId,
          hop_count: nextHop,
          caused_by_intervention_id: event.interventionId,
        },
      },
    });
    await getDb()
      .update(automations)
      .set({ lastTriggeredAt: Date.now(), updatedAt: Date.now() })
      .where(eq(automations.id, rule.id));
    routed += 1;
  }
  return routed;
}

export async function queueMessage({
  sessionId,
  text,
  source,
  idempotencyKey,
  metadata = {},
  expiresAt,
}: {
  sessionId: string;
  text: string;
  source: string;
  idempotencyKey: string;
  metadata?: JsonObject;
  expiresAt?: number;
}): Promise<{ interventionId: string; deliveryId: string; replayed: boolean }> {
  if (new TextEncoder().encode(text).byteLength > 65_536) {
    throw new ApiError(413, "MESSAGE_TOO_LARGE", "Routed message exceeds 65,536 UTF-8 bytes");
  }
  const db = getDb();
  const [existing] = await db
    .select()
    .from(interventions)
    .where(eq(interventions.idempotencyKey, idempotencyKey))
    .limit(1);
  if (existing) {
    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.interventionId, existing.id))
      .limit(1);
    return { interventionId: existing.id, deliveryId: delivery?.id || "", replayed: true };
  }
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!session) throw new ApiError(404, "SESSION_NOT_FOUND", "Automation target session was not found");
  if (session.state === "closed") {
    throw new ApiError(409, "SESSION_CLOSED", "Automation target session is closed");
  }
  const capabilities = parseStoredJson(session.capabilitiesJson);
  if (!Array.isArray(capabilities) || !capabilities.includes("intervention.enqueue_next")) {
    throw new ApiError(409, "SESSION_NOT_CONTROLLABLE", "Automation target does not accept messages");
  }

  const now = Date.now();
  const effectiveExpiresAt = expiresAt ?? now + 86_400_000;
  if (effectiveExpiresAt <= now) {
    throw new ApiError(409, "ROUTING_DEADLINE_EXCEEDED", "The routed message deadline has passed");
  }
  const interventionId = makeId("int");
  const deliveryId = makeId("dvy");
  const d1 = getD1();
  try {
    await d1.batch([
      d1.prepare(
        `INSERT INTO interventions
          (id, idempotency_key, session_id, source, mode, expect, content_json,
           expected_run_id, after_sequence, fallback, priority, status, expires_at,
           metadata_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'enqueue_next', 'applied', ?, NULL, NULL, 'reject', 5,
                 'queued', ?, ?, ?, ?)`,
      ).bind(
        interventionId,
        idempotencyKey,
        sessionId,
        source,
        stableJson({ type: "text", text }),
        effectiveExpiresAt,
        stableJson(metadata),
        now,
        now,
      ),
      d1.prepare(
        `INSERT INTO deliveries
          (id, intervention_id, adapter_id, session_id, status, attempt,
           available_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
      ).bind(deliveryId, interventionId, session.adapterId, sessionId, now, now, now),
    ]);
  } catch (error) {
    const [replay] = await db
      .select()
      .from(interventions)
      .where(eq(interventions.idempotencyKey, idempotencyKey))
      .limit(1);
    if (!replay) throw error;
    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.interventionId, replay.id))
      .limit(1);
    return { interventionId: replay.id, deliveryId: delivery?.id || "", replayed: true };
  }
  return { interventionId, deliveryId, replayed: false };
}

export function renderMessageTemplate(template: string, event: RoutedEvent): string {
  const context: Record<string, unknown> = {
    event: {
      id: event.id,
      type: event.type,
      source: event.source,
      session_id: event.sourceSessionId,
      occurred_at: new Date(event.occurredAt).toISOString(),
      data: event.data,
    },
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/gu, (_match, path: string) => {
    const value = path.split(".").reduce<unknown>((current, key) => {
      const object = objectValue(current);
      return object ? object[key] : undefined;
    }, context);
    if (value === undefined || value === null) return "";
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

export function directMessageText(data: JsonValue): string {
  const object = objectValue(data);
  if (typeof object?.text === "string" && object.text.trim()) return object.text;
  const message = objectValue(object?.message);
  if (message?.type === "text" && typeof message.text === "string" && message.text.trim()) {
    return message.text;
  }
  throw new ApiError(
    400,
    "EVENT_MESSAGE_REQUIRED",
    "A targeted event requires data.text or data.message={type:'text',text:'...'}",
  );
}

async function ancestryFromIntervention(interventionId: string | null) {
  if (!interventionId) return null;
  const [row] = await getDb()
    .select({ metadataJson: interventions.metadataJson })
    .from(interventions)
    .where(eq(interventions.id, interventionId))
    .limit(1);
  const metadata = row ? objectValue(parseStoredJson(row.metadataJson)) : null;
  return objectValue(metadata?.automation);
}

function safeHop(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Math.min(Number(value), 1_000) : 0;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
