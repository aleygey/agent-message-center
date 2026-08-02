import { and, count, desc, eq, inArray, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { adapters, deliveries, sessions } from "@/db/schema";
import {
  ApiError,
  created,
  decodeCursor,
  encodeCursor,
  enumValue,
  integerValue,
  jsonObjectField,
  makeId,
  ok,
  optionalString,
  queryInteger,
  readJsonObject,
  requiredString,
  stableJson,
  stringArray,
  withApi,
} from "@/lib/http-api";
import {
  DEFAULT_LEASE_SECONDS,
  SESSION_STATES,
  parseStoredJson,
  sessionView,
} from "@/lib/message-center";
import { drainRoutingJobsBestEffort } from "@/lib/routing-worker";

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 50, { min: 1, max: 200 });
    const adapterId = url.searchParams.get("adapter_id")?.trim() || null;
    const state = url.searchParams.get("state")?.trim() || null;
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const cursorTime = cursor && typeof cursor.updated_at_ms === "number" ? cursor.updated_at_ms : null;
    const cursorId = cursor && typeof cursor.id === "string" ? cursor.id : null;
    const conditions = [];
    if (adapterId) conditions.push(eq(sessions.adapterId, adapterId));
    if (state) conditions.push(eq(sessions.state, state));
    if (cursorTime !== null && cursorId) {
      conditions.push(
        or(
          lt(sessions.updatedAt, cursorTime),
          and(eq(sessions.updatedAt, cursorTime), lt(sessions.id, cursorId)),
        )!,
      );
    }

    const rows = await getDb()
      .select()
      .from(sessions)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(sessions.updatedAt), desc(sessions.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const queueRows = page.length
      ? await getDb()
          .select({ sessionId: deliveries.sessionId, value: count() })
          .from(deliveries)
          .where(
            and(
              inArray(deliveries.sessionId, page.map((row) => row.id)),
              inArray(deliveries.status, ["queued", "leased"]),
            ),
          )
          .groupBy(deliveries.sessionId)
      : [];
    const queueDepthBySession = new Map(queueRows.map((row) => [row.sessionId, row.value]));
    return ok(
      {
        sessions: page.map((row) => ({
          ...sessionView(row),
          queue_depth: queueDepthBySession.get(row.id) ?? 0,
        })),
      },
      undefined,
      {
        next_cursor:
          rows.length > limit && last
            ? encodeCursor({ updated_at_ms: last.updatedAt, id: last.id })
            : null,
      },
    );
  });
}

export async function POST(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const body = await readJsonObject(request);
    const requestedId = optionalString(body, "id", { max: 128 });
    const adapterId = requiredString(body, "adapter_id", { max: 128 });
    const nativeSessionId = requiredString(body, "native_session_id", { max: 256 });
    const name = optionalString(body, "name", { max: 200 });
    const workspace = optionalString(body, "workspace", { max: 1024 });
    const state = enumValue(body, "state", SESSION_STATES, "idle");
    const currentRunId = optionalString(body, "current_run_id", { max: 256 });
    const capabilities = body.capabilities === undefined
      ? null
      : stringArray(body, "capabilities", { required: true });
    const metadata = jsonObjectField(body, "metadata");
    const leaseSeconds = integerValue(body, "lease_ttl_seconds", DEFAULT_LEASE_SECONDS, {
      min: 5,
      max: 300,
    });

    const db = getDb();
    const [adapter] = await db
      .select()
      .from(adapters)
      .where(eq(adapters.id, adapterId))
      .limit(1);
    if (!adapter) throw new ApiError(404, "ADAPTER_NOT_FOUND", "Adapter was not found");

    const [existing] = await db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.adapterId, adapterId),
          eq(sessions.nativeSessionId, nativeSessionId),
        ),
      )
      .limit(1);

    const now = Date.now();
    const id = existing?.id ?? requestedId ?? makeId("ses");
    const effectiveCapabilities = capabilities ?? parseStoredJson(adapter.capabilitiesJson);
    const values = {
      adapterId,
      nativeSessionId,
      name,
      workspace,
      state,
      currentRunId,
      capabilitiesJson: stableJson(effectiveCapabilities),
      metadataJson: stableJson(metadata),
      lastSeenAt: now,
      leaseExpiresAt: Math.min(adapter.leaseExpiresAt, now + leaseSeconds * 1000),
      updatedAt: now,
    };
    const [row] = existing
      ? await db.update(sessions).set(values).where(eq(sessions.id, id)).returning()
      : await db
          .insert(sessions)
          .values({ id, ...values, lastSequence: 0, createdAt: now })
          .returning();

    const response = { session: sessionView(row) };
    await drainRoutingJobsBestEffort();
    return existing ? ok(response, { status: 200 }, { replayed: true }) : created(response);
  });
}
