import { and, asc, desc, eq, gt, lt, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { observations, sessions } from "@/db/schema";
import type { ObservationRow } from "@/db/schema";
import {
  ApiError,
  booleanValue,
  created,
  decodeCursor,
  encodeCursor,
  instantValue,
  jsonField,
  makeId,
  ok,
  optionalInteger,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  stableJson,
  storedJsonEquals,
  withApi,
} from "@/lib/http-api";
import { SESSION_STATES, observationView } from "@/lib/message-center";
import { dispatchAutomationsForObservation } from "@/lib/event-routing";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const runId = url.searchParams.get("run_id")?.trim() || null;
    const type = url.searchParams.get("type")?.trim() || null;
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 500 });
    const afterSequenceRaw = url.searchParams.get("after_sequence");
    const afterSequence = afterSequenceRaw === null
      ? null
      : queryInteger(url, "after_sequence", 0, { min: 0 });
    if (afterSequence !== null && !sessionId) {
      throw new ApiError(400, "VALIDATION_ERROR", "session_id is required with after_sequence");
    }
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const conditions = [];
    if (sessionId) conditions.push(eq(observations.sessionId, sessionId));
    if (runId) conditions.push(eq(observations.runId, runId));
    if (type) conditions.push(eq(observations.type, type));

    if (sessionId) {
      const cursorSequence = cursor && typeof cursor.sequence === "number" ? cursor.sequence : null;
      const minimumSequence = Math.max(afterSequence ?? -1, cursorSequence ?? -1);
      if (minimumSequence >= 0) conditions.push(gt(observations.sequence, minimumSequence));
    } else if (cursor) {
      const cursorTime = typeof cursor.occurred_at_ms === "number" ? cursor.occurred_at_ms : null;
      const cursorId = typeof cursor.id === "string" ? cursor.id : null;
      if (cursorTime === null || !cursorId) {
        throw new ApiError(400, "INVALID_CURSOR", "cursor does not match this observation query");
      }
      conditions.push(
        or(
          lt(observations.occurredAt, cursorTime),
          and(eq(observations.occurredAt, cursorTime), lt(observations.id, cursorId)),
        )!,
      );
    }

    const query = getDb()
      .select()
      .from(observations)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(
        ...(sessionId
          ? [asc(observations.sequence), asc(observations.id)]
          : [desc(observations.occurredAt), desc(observations.id)]),
      )
      .limit(limit + 1);
    const rows = await query;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? sessionId
          ? encodeCursor({ sequence: last.sequence })
          : encodeCursor({ occurred_at_ms: last.occurredAt, id: last.id })
        : null;
    return ok(
      { observations: page.map(observationView) },
      undefined,
      {
        next_cursor: nextCursor,
        last_sequence: sessionId && last ? last.sequence : null,
      },
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const requestedId = optionalString(body, "id", { max: 128 });
    const idempotencyKey = optionalString(body, "idempotency_key", { max: 256 });
    const adapterId = requiredString(body, "adapter_id", { max: 128 });
    const sessionId = requiredString(body, "session_id", { max: 128 });
    const runId = optionalString(body, "run_id", { max: 256 });
    const sequence = optionalInteger(body, "sequence", { min: 0 });
    if (sequence === null) {
      throw new ApiError(400, "VALIDATION_ERROR", "sequence is required and must be an integer");
    }
    const type = requiredString(body, "type", {
      max: 160,
      pattern: /^[a-zA-Z][a-zA-Z0-9_.-]*$/u,
    });
    const payload = jsonField(body, "payload");
    const causationId = optionalString(body, "causation_id", { max: 128 });
    const interventionId = optionalString(body, "intervention_id", { max: 128 });
    const transient = booleanValue(body, "transient", false);
    const now = Date.now();
    const occurredAt = instantValue(body, "occurred_at", now);
    const payloadJson = stableJson(payload);
    const db = getDb();

    if (idempotencyKey) {
      const [existing] = await db
        .select()
        .from(observations)
        .where(eq(observations.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        assertIdempotentReplay(existing, {
          adapterId,
          sessionId,
          runId,
          sequence,
          type,
          payloadJson,
          causationId,
          interventionId,
          transient,
        });
        await dispatchAutomationsForObservation(existing);
        return ok({ observation: observationView(existing) }, { status: 200 }, { replayed: true });
      }
    }

    const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!session) throw new ApiError(404, "SESSION_NOT_FOUND", "Session was not found");
    if (session.adapterId !== adapterId) {
      throw new ApiError(403, "ADAPTER_SESSION_MISMATCH", "Adapter does not own this session");
    }

    const [atSequence] = await db
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.sessionId, sessionId),
          eq(observations.sequence, sequence),
        ),
      )
      .limit(1);
    if (atSequence) {
      assertObservationMatches(atSequence, {
        adapterId,
        sessionId,
        runId,
        sequence,
        type,
        payloadJson,
        causationId,
        interventionId,
        transient,
      }, "SEQUENCE_CONFLICT");
      await dispatchAutomationsForObservation(atSequence);
      return ok({ observation: observationView(atSequence) }, { status: 200 }, { replayed: true });
    }

    const id = requestedId ?? makeId("obs");
    let row;
    try {
      [row] = await db
        .insert(observations)
        .values({
          id,
          idempotencyKey,
          adapterId,
          sessionId,
          runId,
          sequence,
          type,
          payloadJson,
          causationId,
          interventionId,
          transient,
          occurredAt,
          createdAt: now,
        })
        .returning();
    } catch (error) {
      if (idempotencyKey) {
        const [existing] = await db
          .select()
          .from(observations)
          .where(eq(observations.idempotencyKey, idempotencyKey))
          .limit(1);
        if (existing) {
          assertIdempotentReplay(existing, {
            adapterId,
            sessionId,
            runId,
            sequence,
            type,
            payloadJson,
            causationId,
            interventionId,
            transient,
          });
          await dispatchAutomationsForObservation(existing);
          return ok({ observation: observationView(existing) }, { status: 200 }, { replayed: true });
        }
      }
      throw error;
    }

    const sessionStateUpdate = lifecycleUpdate(type, payload, runId);
    await db
      .update(sessions)
      .set({
        lastSequence: sql`max(${sessions.lastSequence}, ${sequence})`,
        lastSeenAt: now,
        updatedAt: now,
        ...sessionStateUpdate,
      })
      .where(
        and(
          eq(sessions.id, sessionId),
          lte(sessions.lastSequence, sequence),
        ),
      );

    await dispatchAutomationsForObservation(row);

    return created({ observation: observationView(row) });
  });
}

type ObservationSignature = {
  adapterId: string;
  sessionId: string;
  runId: string | null;
  sequence: number;
  type: string;
  payloadJson: string;
  causationId: string | null;
  interventionId: string | null;
  transient: boolean;
};

function assertIdempotentReplay(row: ObservationRow, expected: ObservationSignature): void {
  assertObservationMatches(row, expected, "IDEMPOTENCY_CONFLICT");
}

function assertObservationMatches(
  row: ObservationRow,
  expected: ObservationSignature,
  code: "IDEMPOTENCY_CONFLICT" | "SEQUENCE_CONFLICT",
): void {
  const matches =
    row.adapterId === expected.adapterId &&
    row.sessionId === expected.sessionId &&
    row.runId === expected.runId &&
    row.sequence === expected.sequence &&
    row.type === expected.type &&
    storedJsonEquals(row.payloadJson, expected.payloadJson) &&
    row.causationId === expected.causationId &&
    row.interventionId === expected.interventionId &&
    row.transient === expected.transient;
  if (!matches) {
    throw new ApiError(
      409,
      code,
      code === "IDEMPOTENCY_CONFLICT"
        ? "idempotency_key was already used for a different observation"
        : "A different observation already uses this session sequence",
      { observation_id: row.id },
    );
  }
}

function lifecycleUpdate(
  type: string,
  payload: import("@/lib/http-api").JsonValue,
  runId: string | null,
): Partial<typeof sessions.$inferInsert> {
  if (type === "run.started") return { state: "active", currentRunId: runId };
  if (["run.completed", "run.failed", "run.cancelled"].includes(type)) {
    return { state: "idle", currentRunId: null };
  }
  if (type === "session.state.changed" && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const state = payload.state;
    if (typeof state === "string" && SESSION_STATES.includes(state as (typeof SESSION_STATES)[number])) {
      return { state };
    }
  }
  return {};
}
