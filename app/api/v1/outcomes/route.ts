import { and, desc, eq, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { deliveries, interventions, outcomes, sessions } from "@/db/schema";
import type { OutcomeRow } from "@/db/schema";
import {
  ApiError,
  created,
  decodeCursor,
  encodeCursor,
  enumValue,
  instantValue,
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
import { OUTCOME_STATUSES, outcomeView } from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 500 });
    const interventionId = url.searchParams.get("intervention_id")?.trim() || null;
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const runId = url.searchParams.get("run_id")?.trim() || null;
    const status = url.searchParams.get("status")?.trim() || null;
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const cursorTime = cursor && typeof cursor.occurred_at_ms === "number" ? cursor.occurred_at_ms : null;
    const cursorId = cursor && typeof cursor.id === "string" ? cursor.id : null;
    const conditions = [];
    if (interventionId) conditions.push(eq(outcomes.interventionId, interventionId));
    if (sessionId) conditions.push(eq(outcomes.sessionId, sessionId));
    if (runId) conditions.push(eq(outcomes.runId, runId));
    if (status) conditions.push(eq(outcomes.status, status));
    if (cursorTime !== null && cursorId) {
      conditions.push(
        or(
          lt(outcomes.occurredAt, cursorTime),
          and(eq(outcomes.occurredAt, cursorTime), lt(outcomes.id, cursorId)),
        )!,
      );
    }
    const rows = await getDb()
      .select()
      .from(outcomes)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(outcomes.occurredAt), desc(outcomes.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return ok(
      { outcomes: page.map(outcomeView) },
      undefined,
      {
        next_cursor:
          rows.length > limit && last
            ? encodeCursor({ occurred_at_ms: last.occurredAt, id: last.id })
            : null,
      },
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const requestedId = optionalString(body, "id", { max: 128 });
    const idempotencyKey = optionalString(body, "idempotency_key", { max: 256 });
    const interventionId = requiredString(body, "intervention_id", { max: 128 });
    const suppliedDeliveryId = optionalString(body, "delivery_id", { max: 128 });
    const suppliedAdapterId = optionalString(body, "adapter_id", { max: 128 });
    const suppliedSessionId = optionalString(body, "session_id", { max: 128 });
    const runId = optionalString(body, "run_id", { max: 256 });
    const status = enumValue(body, "status", OUTCOME_STATUSES);
    const appliedAt = optionalString(body, "applied_at", { max: 128 });
    const evidenceId = optionalString(body, "evidence_id", { max: 256 });
    const detail = jsonObjectField(body, "detail");
    const detailJson = stableJson(detail);
    const now = Date.now();
    const occurredAt = instantValue(body, "occurred_at", now);
    const db = getDb();

    if (idempotencyKey) {
      const [existing] = await db
        .select()
        .from(outcomes)
        .where(eq(outcomes.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        assertIdempotentReplay(existing, {
          interventionId,
          suppliedDeliveryId,
          suppliedAdapterId,
          suppliedSessionId,
          runId,
          status,
          appliedAt,
          evidenceId,
          detailJson,
        });
        return ok({ outcome: outcomeView(existing) }, { status: 200 }, { replayed: true });
      }
    }

    const [intervention] = await db
      .select()
      .from(interventions)
      .where(eq(interventions.id, interventionId))
      .limit(1);
    if (!intervention) {
      throw new ApiError(404, "INTERVENTION_NOT_FOUND", "Intervention was not found");
    }
    const [session] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, intervention.sessionId))
      .limit(1);
    if (!session) throw new ApiError(404, "SESSION_NOT_FOUND", "Target session was not found");
    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.interventionId, interventionId))
      .limit(1);
    if (suppliedSessionId && suppliedSessionId !== intervention.sessionId) {
      throw new ApiError(409, "SESSION_MISMATCH", "session_id does not match the intervention");
    }
    if (suppliedAdapterId && suppliedAdapterId !== session.adapterId) {
      throw new ApiError(409, "ADAPTER_MISMATCH", "adapter_id does not own the target session");
    }
    if (suppliedDeliveryId && suppliedDeliveryId !== delivery?.id) {
      throw new ApiError(409, "DELIVERY_MISMATCH", "delivery_id does not match the intervention");
    }
    if (!delivery) {
      throw new ApiError(409, "DELIVERY_NOT_FOUND", "Intervention has no delivery record");
    }
    if (delivery.status !== "accepted") {
      throw new ApiError(
        409,
        "DELIVERY_NOT_ACCEPTED",
        "Adapter must acknowledge the delivery before publishing its outcome",
        { delivery_status: delivery.status },
      );
    }

    const id = requestedId ?? makeId("out");
    let row;
    try {
      [row] = await db
        .insert(outcomes)
        .values({
          id,
          idempotencyKey,
          interventionId,
          deliveryId: delivery.id,
          adapterId: session.adapterId,
          sessionId: intervention.sessionId,
          runId,
          status,
          appliedAt,
          evidenceId,
          detailJson,
          occurredAt,
          createdAt: now,
        })
        .returning();
    } catch (error) {
      if (idempotencyKey) {
        const [existing] = await db
          .select()
          .from(outcomes)
          .where(eq(outcomes.idempotencyKey, idempotencyKey))
          .limit(1);
        if (existing) {
          assertIdempotentReplay(existing, {
            interventionId,
            suppliedDeliveryId,
            suppliedAdapterId,
            suppliedSessionId,
            runId,
            status,
            appliedAt,
            evidenceId,
            detailJson,
          });
          return ok({ outcome: outcomeView(existing) }, { status: 200 }, { replayed: true });
        }
      }
      throw error;
    }

    await db
      .update(interventions)
      .set({ status, updatedAt: now })
      .where(eq(interventions.id, interventionId));
    return created({ outcome: outcomeView(row) });
  });
}

type OutcomeSignature = {
  interventionId: string;
  suppliedDeliveryId: string | null;
  suppliedAdapterId: string | null;
  suppliedSessionId: string | null;
  runId: string | null;
  status: string;
  appliedAt: string | null;
  evidenceId: string | null;
  detailJson: string;
};

function assertIdempotentReplay(row: OutcomeRow, expected: OutcomeSignature): void {
  const matches =
    row.interventionId === expected.interventionId &&
    (!expected.suppliedDeliveryId || row.deliveryId === expected.suppliedDeliveryId) &&
    (!expected.suppliedAdapterId || row.adapterId === expected.suppliedAdapterId) &&
    (!expected.suppliedSessionId || row.sessionId === expected.suppliedSessionId) &&
    row.runId === expected.runId &&
    row.status === expected.status &&
    row.appliedAt === expected.appliedAt &&
    row.evidenceId === expected.evidenceId &&
    storedJsonEquals(row.detailJson, expected.detailJson);
  if (!matches) {
    throw new ApiError(
      409,
      "IDEMPOTENCY_CONFLICT",
      "idempotency_key was already used for a different outcome",
      { outcome_id: row.id },
    );
  }
}
