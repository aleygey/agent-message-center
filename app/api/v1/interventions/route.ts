import { and, desc, eq, lt, or } from "drizzle-orm";
import { getD1, getDb } from "@/db";
import { deliveries, interventions, sessions } from "@/db/schema";
import type { InterventionRow } from "@/db/schema";
import {
  ApiError,
  created,
  decodeCursor,
  encodeCursor,
  enumValue,
  instantValue,
  integerValue,
  jsonField,
  jsonObjectField,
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
import {
  DEFAULT_INTERVENTION_TTL_SECONDS,
  INTERVENTION_EXPECTATIONS,
  INTERVENTION_FALLBACKS,
  INTERVENTION_MODES,
  deliveryView,
  interventionView,
} from "@/lib/message-center";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 50, { min: 1, max: 200 });
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const status = url.searchParams.get("status")?.trim() || null;
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const cursorTime = cursor && typeof cursor.created_at_ms === "number" ? cursor.created_at_ms : null;
    const cursorId = cursor && typeof cursor.id === "string" ? cursor.id : null;
    const conditions = [];
    if (sessionId) conditions.push(eq(interventions.sessionId, sessionId));
    if (status) conditions.push(eq(interventions.status, status));
    if (cursorTime !== null && cursorId) {
      conditions.push(
        or(
          lt(interventions.createdAt, cursorTime),
          and(eq(interventions.createdAt, cursorTime), lt(interventions.id, cursorId)),
        )!,
      );
    }
    const rows = await getDb()
      .select()
      .from(interventions)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(interventions.createdAt), desc(interventions.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return ok(
      { interventions: page.map(interventionView) },
      undefined,
      {
        next_cursor:
          rows.length > limit && last
            ? encodeCursor({ created_at_ms: last.createdAt, id: last.id })
            : null,
      },
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const sessionId = requiredString(body, "session_id", { max: 128 });
    const mode = enumValue(body, "mode", INTERVENTION_MODES, "enqueue_next");
    const expectation = enumValue(body, "expect", INTERVENTION_EXPECTATIONS, "applied");
    const fallback = enumValue(body, "fallback", INTERVENTION_FALLBACKS, "reject");
    const expectedRunId = optionalString(body, "expected_run_id", { max: 256 });
    if (mode === "steer_current" && !expectedRunId) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "expected_run_id is required when mode is steer_current",
      );
    }
    const afterSequence = optionalInteger(body, "after_sequence", { min: 0 });
    const priority = integerValue(body, "priority", 5, { min: 0, max: 9 });
    const source = optionalString(body, "source", { max: 256 }) ?? "local";
    const content = jsonField(body, "content", true);
    if (content === null) {
      throw new ApiError(400, "VALIDATION_ERROR", "content must not be null");
    }
    const metadata = jsonObjectField(body, "metadata");
    const contentJson = stableJson(content);
    const metadataJson = stableJson(metadata);
    const requestedId = optionalString(body, "id", { max: 128 });
    const bodyKey = optionalString(body, "idempotency_key", { max: 256 });
    const headerKey = request.headers.get("idempotency-key")?.trim() || null;
    if (headerKey && headerKey.length > 256) {
      throw new ApiError(400, "VALIDATION_ERROR", "Idempotency-Key is too long");
    }
    if (bodyKey && headerKey && bodyKey !== headerKey) {
      throw new ApiError(
        400,
        "IDEMPOTENCY_KEY_MISMATCH",
        "Body idempotency_key and Idempotency-Key header must match",
      );
    }
    const idempotencyKey = headerKey ?? bodyKey;

    const now = Date.now();
    const ttlSeconds = integerValue(
      body,
      "ttl_seconds",
      DEFAULT_INTERVENTION_TTL_SECONDS,
      { min: 1, max: 2_592_000 },
    );
    const expiresAt = instantValue(body, "expires_at", now + ttlSeconds * 1000);
    if (expiresAt <= now) {
      throw new ApiError(400, "INVALID_EXPIRY", "expires_at must be in the future");
    }
    if (expiresAt > now + 2_592_000_000) {
      throw new ApiError(400, "INVALID_EXPIRY", "expires_at must be within 30 days");
    }

    const db = getDb();
    if (idempotencyKey) {
      const [existing] = await db
        .select()
        .from(interventions)
        .where(eq(interventions.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        assertIdempotentReplay(existing, {
          sessionId,
          source,
          mode,
          expectation,
          contentJson,
          expectedRunId,
          afterSequence,
          fallback,
          priority,
          metadataJson,
        });
        const [delivery] = await db
          .select()
          .from(deliveries)
          .where(eq(deliveries.interventionId, existing.id))
          .limit(1);
        return ok(
          {
            intervention: interventionView(existing),
            delivery: delivery ? deliveryView(delivery) : null,
          },
          { status: 200 },
          { replayed: true },
        );
      }
    }

    const [session] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!session) throw new ApiError(404, "SESSION_NOT_FOUND", "Target session was not found");
    if (session.state === "closed") {
      throw new ApiError(409, "SESSION_CLOSED", "Target session is closed");
    }
    if (afterSequence !== null && afterSequence > session.lastSequence) {
      throw new ApiError(
        409,
        "SEQUENCE_AHEAD",
        "after_sequence is ahead of the latest observation for the target session",
        { last_sequence: session.lastSequence },
      );
    }

    const interventionId = requestedId ?? makeId("int");
    const deliveryId = makeId("dvy");
    const d1 = getD1();
    try {
      await d1.batch([
        d1
          .prepare(
            `INSERT INTO interventions
              (id, idempotency_key, session_id, source, mode, expect, content_json,
               expected_run_id, after_sequence, fallback, priority, status, expires_at,
               metadata_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
          )
          .bind(
            interventionId,
            idempotencyKey,
            sessionId,
            source,
            mode,
            expectation,
            contentJson,
            expectedRunId,
            afterSequence,
            fallback,
            priority,
            expiresAt,
            metadataJson,
            now,
            now,
          ),
        d1
          .prepare(
            `INSERT INTO deliveries
              (id, intervention_id, adapter_id, session_id, status, attempt,
               available_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
          )
          .bind(
            deliveryId,
            interventionId,
            session.adapterId,
            sessionId,
            now,
            now,
            now,
          ),
      ]);
    } catch (error) {
      if (idempotencyKey) {
        const [existing] = await db
          .select()
          .from(interventions)
          .where(eq(interventions.idempotencyKey, idempotencyKey))
          .limit(1);
        if (existing) {
          assertIdempotentReplay(existing, {
            sessionId,
            source,
            mode,
            expectation,
            contentJson,
            expectedRunId,
            afterSequence,
            fallback,
            priority,
            metadataJson,
          });
          const [delivery] = await db
            .select()
            .from(deliveries)
            .where(eq(deliveries.interventionId, existing.id))
            .limit(1);
          return ok(
            {
              intervention: interventionView(existing),
              delivery: delivery ? deliveryView(delivery) : null,
            },
            { status: 200 },
            { replayed: true },
          );
        }
      }
      throw error;
    }

    const [intervention] = await db
      .select()
      .from(interventions)
      .where(eq(interventions.id, interventionId))
      .limit(1);
    const [delivery] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, deliveryId))
      .limit(1);
    return created({
      intervention: interventionView(intervention),
      delivery: deliveryView(delivery),
    });
  });
}

type ReplaySignature = {
  sessionId: string;
  source: string;
  mode: string;
  expectation: string;
  contentJson: string;
  expectedRunId: string | null;
  afterSequence: number | null;
  fallback: string;
  priority: number;
  metadataJson: string;
};

function assertIdempotentReplay(row: InterventionRow, expected: ReplaySignature): void {
  const matches =
    row.sessionId === expected.sessionId &&
    row.source === expected.source &&
    row.mode === expected.mode &&
    row.expect === expected.expectation &&
    storedJsonEquals(row.contentJson, expected.contentJson) &&
    row.expectedRunId === expected.expectedRunId &&
    row.afterSequence === expected.afterSequence &&
    row.fallback === expected.fallback &&
    row.priority === expected.priority &&
    storedJsonEquals(row.metadataJson, expected.metadataJson);
  if (!matches) {
    throw new ApiError(
      409,
      "IDEMPOTENCY_CONFLICT",
      "idempotency_key was already used for a different intervention",
      { intervention_id: row.id },
    );
  }
}
