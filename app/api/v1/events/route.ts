import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { events, observations, type EventRow } from "@/db/schema";
import {
  ApiError,
  created,
  instantValue,
  jsonField,
  jsonObjectField,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  stableJson,
  storedJsonEquals,
  withApi,
} from "@/lib/http-api";
import {
  dispatchAutomationsForExternalEvent,
  routeExternalEventDirect,
} from "@/lib/event-routing";
import { externalEventView, observationEventView } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 500 });
    const type = url.searchParams.get("type")?.trim() || null;
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const origin = url.searchParams.get("origin")?.trim() || null;
    const db = getDb();
    const externalConditions = [];
    const observationConditions = [];
    if (type) {
      externalConditions.push(eq(events.type, type));
      observationConditions.push(eq(observations.type, type));
    }
    if (sessionId) {
      externalConditions.push(eq(events.targetSessionId, sessionId));
      observationConditions.push(eq(observations.sessionId, sessionId));
    }
    const [externalRows, observationRows] = await Promise.all([
      origin === "agent"
        ? Promise.resolve([])
        : db.select().from(events)
            .where(externalConditions.length ? and(...externalConditions) : undefined)
            .orderBy(desc(events.occurredAt), desc(events.id))
            .limit(limit),
      origin === "connector"
        ? Promise.resolve([])
        : db.select().from(observations)
            .where(observationConditions.length ? and(...observationConditions) : undefined)
            .orderBy(desc(observations.occurredAt), desc(observations.id))
            .limit(limit),
    ]);
    const unified = [
      ...externalRows.map((row) => externalEventView(row)),
      ...observationRows.map((row) => observationEventView(row)),
    ]
      .sort((left, right) => String(right.time).localeCompare(String(left.time)) ||
        String(right.id).localeCompare(String(left.id)))
      .slice(0, limit);
    return ok({ events: unified });
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const specVersion = optionalString(body, "specversion", { max: 16 }) || "1.0";
    if (specVersion !== "1.0") {
      throw new ApiError(400, "UNSUPPORTED_EVENT_VERSION", "specversion must be 1.0");
    }
    const requestedId = optionalString(body, "id", { max: 128 });
    const source = requiredString(body, "source", { max: 512 });
    const type = requiredString(body, "type", {
      max: 160,
      pattern: /^[a-zA-Z][a-zA-Z0-9_.-]*$/u,
    });
    const subject = optionalString(body, "subject", { max: 512 });
    const data = jsonField(body, "data");
    const extensions = jsonObjectField(body, "extensions");
    const idempotencyKey = optionalString(body, "idempotency_key", { max: 256 }) ||
      (requestedId ? `${source}:${requestedId}`.slice(0, 256) : null);
    const target = body.target === undefined || body.target === null
      ? null
      : asObject(body.target, "target");
    const targetType = target ? optionalString(target, "type", { max: 32 }) || "session" : null;
    if (targetType && targetType !== "session") {
      throw new ApiError(400, "UNSUPPORTED_TARGET", "Only target.type=session is currently supported");
    }
    const targetSessionId = target ? requiredString(target, "session_id", { max: 128 }) : null;
    const now = Date.now();
    const occurredAt = instantValue(body, "time", now);
    const dataJson = stableJson(data);
    const extensionsJson = stableJson(extensions);
    const db = getDb();

    let row: EventRow | undefined;
    if (idempotencyKey) {
      [row] = await db.select().from(events)
        .where(eq(events.idempotencyKey, idempotencyKey)).limit(1);
    }
    if (!row && requestedId) {
      [row] = await db.select().from(events).where(eq(events.id, requestedId)).limit(1);
    }
    let replayed = Boolean(row);
    if (row) {
      assertReplay(row, { source, type, subject, targetSessionId, dataJson, extensionsJson });
    } else {
      const id = requestedId || makeId("evt");
      try {
        [row] = await db.insert(events).values({
          id,
          idempotencyKey,
          source,
          type,
          subject,
          targetSessionId,
          dataJson,
          extensionsJson,
          status: "received",
          interventionId: null,
          occurredAt,
          createdAt: now,
          updatedAt: now,
        }).returning();
      } catch (error) {
        if (!idempotencyKey) throw error;
        [row] = await db.select().from(events)
          .where(eq(events.idempotencyKey, idempotencyKey)).limit(1);
        if (!row) throw error;
        assertReplay(row, { source, type, subject, targetSessionId, dataJson, extensionsJson });
        replayed = true;
      }
    }

    const directInterventionId = await routeExternalEventDirect(row);
    const automationCount = row.targetSessionId
      ? 0
      : await dispatchAutomationsForExternalEvent(row);
    if (!directInterventionId && automationCount === 0 && row.status === "received") {
      await db.update(events).set({ status: "unrouted", updatedAt: Date.now() })
        .where(eq(events.id, row.id));
    }
    [row] = await db.select().from(events).where(eq(events.id, row.id)).limit(1);
    const payload = {
      event: externalEventView(row),
      routing: {
        direct_intervention_id: directInterventionId,
        automation_count: automationCount,
      },
    };
    return replayed ? ok(payload, undefined, { replayed: true }) : created(payload);
  });
}

function asObject(value: unknown, label: string): import("@/lib/http-api").JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", `${label} must be an object`);
  }
  return value as import("@/lib/http-api").JsonObject;
}

function assertReplay(
  row: EventRow,
  expected: {
    source: string;
    type: string;
    subject: string | null;
    targetSessionId: string | null;
    dataJson: string;
    extensionsJson: string;
  },
) {
  if (
    row.source !== expected.source ||
    row.type !== expected.type ||
    row.subject !== expected.subject ||
    row.targetSessionId !== expected.targetSessionId ||
    !storedJsonEquals(row.dataJson, expected.dataJson) ||
    !storedJsonEquals(row.extensionsJson, expected.extensionsJson)
  ) {
    throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Event id was already used with different data");
  }
}
