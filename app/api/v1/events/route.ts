import { and, desc, eq } from "drizzle-orm";
import { getD1, getDb } from "@/db";
import {
  automationExecutions,
  events,
  observations,
  routingJobs,
  type EventRow,
} from "@/db/schema";
import {
  ApiError,
  created,
  instantValue,
  integerValue,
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
  DEFAULT_EVENT_ROUTING_TTL_SECONDS,
  externalEventView,
  observationEventView,
  routingJobView,
} from "@/lib/message-center";
import { processRoutingJobs } from "@/lib/routing-worker";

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
    const ttlSeconds = integerValue(
      body,
      "ttl_seconds",
      DEFAULT_EVENT_ROUTING_TTL_SECONDS,
      { min: 1, max: 2_592_000 },
    );
    const deadlineFields = ["expiresat", "deadline", "expires_at"]
      .filter((key) => body[key] !== undefined && body[key] !== null);
    if (deadlineFields.length > 1) {
      throw new ApiError(
        400,
        "AMBIGUOUS_EVENT_DEADLINE",
        "Use only one of expiresat, deadline, or expires_at",
      );
    }
    const expiresAt = deadlineFields.length
      ? instantValue(body, deadlineFields[0], now + ttlSeconds * 1000)
      : now + ttlSeconds * 1000;
    // A relative ttl_seconds is intentionally not part of replay equality: a
    // retry must preserve the first event's absolute deadline instead of
    // recomputing it from the retry time.
    const deadlineSpecified = deadlineFields.length > 0;
    if (expiresAt <= now) {
      throw new ApiError(400, "INVALID_EVENT_DEADLINE", "Event routing deadline must be in the future");
    }
    if (expiresAt > now + 2_592_000_000) {
      throw new ApiError(400, "INVALID_EVENT_DEADLINE", "Event routing deadline must be within 30 days");
    }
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
      assertReplay(row, {
        source,
        type,
        subject,
        targetSessionId,
        dataJson,
        extensionsJson,
        expiresAt: deadlineSpecified ? expiresAt : null,
      });
    } else {
      const id = requestedId || makeId("evt");
      const routingJobId = makeId("rtj");
      try {
        const d1 = getD1();
        await d1.batch([
          d1.prepare(
            `INSERT INTO events
              (id, idempotency_key, source, type, subject, target_session_id,
               data_json, extensions_json, status, intervention_id, expires_at,
               occurred_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', NULL, ?, ?, ?, ?)`,
          ).bind(
            id,
            idempotencyKey,
            source,
            type,
            subject,
            targetSessionId,
            dataJson,
            extensionsJson,
            expiresAt,
            occurredAt,
            now,
            now,
          ),
          d1.prepare(
            `INSERT INTO routing_jobs
              (id, event_id, status, attempt, available_at, created_at, updated_at)
             VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
          ).bind(routingJobId, id, now, now, now),
        ]);
        [row] = await db.select().from(events).where(eq(events.id, id)).limit(1);
      } catch (error) {
        if (!idempotencyKey) throw error;
        [row] = await db.select().from(events)
          .where(eq(events.idempotencyKey, idempotencyKey)).limit(1);
        if (!row) throw error;
        assertReplay(row, {
          source,
          type,
          subject,
          targetSessionId,
          dataJson,
          extensionsJson,
          expiresAt: deadlineSpecified ? expiresAt : null,
        });
        replayed = true;
      }
    }

    const d1 = getD1();
    await d1.prepare(
      `INSERT OR IGNORE INTO routing_jobs
        (id, event_id, status, attempt, available_at, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(makeId("rtj"), row.id, now, now, now).run();
    try {
      await processRoutingJobs({ eventId: row.id, limit: 1 });
    } catch (error) {
      // Ingestion is acknowledged once Event + RoutingJob are durable. A
      // transient router failure must not turn that successful write into an
      // ambiguous producer error; periodic drains will retry the outbox row.
      console.warn("event routing drain failed", error instanceof Error ? error.message : error);
    }
    [row] = await db.select().from(events).where(eq(events.id, row.id)).limit(1);
    const [routingJob] = await db.select().from(routingJobs)
      .where(eq(routingJobs.eventId, row.id)).limit(1);
    const executions = routingJob
      ? await db.select().from(automationExecutions)
        .where(eq(automationExecutions.routingJobId, routingJob.id))
      : [];
    const payload = {
      event: externalEventView(row),
      routing: {
        direct_intervention_id: row.targetSessionId ? row.interventionId : null,
        automation_count: executions.filter((item) =>
          ["completed", "coalesced"].includes(item.status)
        ).length,
        job: routingJob ? routingJobView(routingJob) : null,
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
    expiresAt: number | null;
  },
) {
  if (
    row.source !== expected.source ||
    row.type !== expected.type ||
    row.subject !== expected.subject ||
    row.targetSessionId !== expected.targetSessionId ||
    (expected.expiresAt !== null && row.expiresAt !== expected.expiresAt) ||
    !storedJsonEquals(row.dataJson, expected.dataJson) ||
    !storedJsonEquals(row.extensionsJson, expected.extensionsJson)
  ) {
    throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "Event id was already used with different data");
  }
}
