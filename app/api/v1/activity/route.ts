import { and, count, desc, eq, gt, inArray, lt } from "drizzle-orm";
import { getDb } from "@/db";
import {
  adapters,
  deliveries,
  interventions,
  observations,
  outcomes,
  sessions,
} from "@/db/schema";
import {
  ApiError,
  decodeCursor,
  encodeCursor,
  ok,
  queryInteger,
  withApi,
  type JsonObject,
} from "@/lib/http-api";
import {
  deliveryView,
  interventionView,
  observationView,
  outcomeView,
} from "@/lib/message-center";

type ActivityItem = JsonObject & { _time: number; _sort: string };

export async function GET(request: Request): Promise<Response> {
  return withApi(request, async () => {
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 100, { min: 1, max: 300 });
    const sessionId = url.searchParams.get("session_id")?.trim() || null;
    const adapterId = url.searchParams.get("adapter_id")?.trim() || null;
    const kind = url.searchParams.get("kind")?.trim() || null;
    const allowedKinds = ["observation", "intervention", "delivery", "outcome"];
    if (kind && !allowedKinds.includes(kind)) {
      throw new ApiError(400, "VALIDATION_ERROR", `kind must be one of: ${allowedKinds.join(", ")}`);
    }
    const cursor = decodeCursor(url.searchParams.get("cursor"));
    const before = cursor && typeof cursor.occurred_at_ms === "number"
      ? cursor.occurred_at_ms
      : null;
    const beforeSort = cursor && typeof cursor.sort_key === "string" ? cursor.sort_key : null;
    const db = getDb();
    const perKindLimit = limit + 1;
    const items: ActivityItem[] = [];

    if (!kind || kind === "observation") {
      const conditions = [];
      if (sessionId) conditions.push(eq(observations.sessionId, sessionId));
      if (adapterId) conditions.push(eq(observations.adapterId, adapterId));
      if (before !== null) conditions.push(lt(observations.occurredAt, before + 1));
      const rows = await db
        .select()
        .from(observations)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(observations.occurredAt), desc(observations.id))
        .limit(perKindLimit);
      for (const row of rows) {
        const sort = `observation:${row.id}`;
        if (before !== null && row.occurredAt === before && beforeSort && sort >= beforeSort) continue;
        items.push({
          id: row.id,
          kind: "observation",
          type: row.type,
          status: observationStatus(row.type),
          session_id: row.sessionId,
          adapter_id: row.adapterId,
          run_id: row.runId,
          occurred_at: new Date(row.occurredAt).toISOString(),
          data: observationView(row),
          _time: row.occurredAt,
          _sort: sort,
        });
      }
    }

    if (!kind || kind === "intervention") {
      const conditions = [];
      if (sessionId) conditions.push(eq(interventions.sessionId, sessionId));
      if (before !== null) conditions.push(lt(interventions.createdAt, before + 1));
      if (adapterId) conditions.push(eq(sessions.adapterId, adapterId));
      const rows = await db
        .select({ intervention: interventions, adapterId: sessions.adapterId })
        .from(interventions)
        .innerJoin(sessions, eq(interventions.sessionId, sessions.id))
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(interventions.createdAt), desc(interventions.id))
        .limit(perKindLimit);
      for (const row of rows) {
        const sort = `intervention:${row.intervention.id}`;
        if (
          before !== null &&
          row.intervention.createdAt === before &&
          beforeSort &&
          sort >= beforeSort
        ) continue;
        items.push({
          id: row.intervention.id,
          kind: "intervention",
          type: `intervention.${row.intervention.mode}`,
          status: row.intervention.status,
          session_id: row.intervention.sessionId,
          adapter_id: row.adapterId,
          run_id: row.intervention.expectedRunId,
          occurred_at: new Date(row.intervention.createdAt).toISOString(),
          data: interventionView(row.intervention),
          _time: row.intervention.createdAt,
          _sort: sort,
        });
      }
    }

    if (!kind || kind === "delivery") {
      const conditions = [];
      if (sessionId) conditions.push(eq(deliveries.sessionId, sessionId));
      if (adapterId) conditions.push(eq(deliveries.adapterId, adapterId));
      if (before !== null) conditions.push(lt(deliveries.updatedAt, before + 1));
      const rows = await db
        .select()
        .from(deliveries)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(deliveries.updatedAt), desc(deliveries.id))
        .limit(perKindLimit);
      for (const row of rows) {
        const sort = `delivery:${row.id}`;
        if (before !== null && row.updatedAt === before && beforeSort && sort >= beforeSort) continue;
        items.push({
          id: row.id,
          kind: "delivery",
          type: "delivery.status",
          status: row.status,
          session_id: row.sessionId,
          adapter_id: row.adapterId,
          run_id: null,
          occurred_at: new Date(row.updatedAt).toISOString(),
          data: deliveryView(row),
          _time: row.updatedAt,
          _sort: sort,
        });
      }
    }

    if (!kind || kind === "outcome") {
      const conditions = [];
      if (sessionId) conditions.push(eq(outcomes.sessionId, sessionId));
      if (adapterId) conditions.push(eq(outcomes.adapterId, adapterId));
      if (before !== null) conditions.push(lt(outcomes.occurredAt, before + 1));
      const rows = await db
        .select()
        .from(outcomes)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(outcomes.occurredAt), desc(outcomes.id))
        .limit(perKindLimit);
      for (const row of rows) {
        const sort = `outcome:${row.id}`;
        if (before !== null && row.occurredAt === before && beforeSort && sort >= beforeSort) continue;
        items.push({
          id: row.id,
          kind: "outcome",
          type: "intervention.outcome",
          status: row.status,
          session_id: row.sessionId,
          adapter_id: row.adapterId,
          run_id: row.runId,
          occurred_at: new Date(row.occurredAt).toISOString(),
          data: outcomeView(row),
          _time: row.occurredAt,
          _sort: sort,
        });
      }
    }

    items.sort((left, right) => right._time - left._time || right._sort.localeCompare(left._sort));
    const page = items.slice(0, limit);
    const hasMore = items.length > limit;
    const last = page.at(-1);
    const now = Date.now();
    const hourAgo = now - 3_600_000;
    const [[onlineAdapters], [activeSessions], [queuedDeliveries], [recentFailures]] =
      await Promise.all([
        db
          .select({ value: count() })
          .from(adapters)
          .where(gt(adapters.leaseExpiresAt, now)),
        db
          .select({ value: count() })
          .from(sessions)
          .where(and(inArray(sessions.state, ["active", "waiting"]), gt(sessions.leaseExpiresAt, now))),
        db
          .select({ value: count() })
          .from(deliveries)
          .where(inArray(deliveries.status, ["queued", "leased"])),
        db
          .select({ value: count() })
          .from(observations)
          .where(
            and(
              inArray(observations.type, ["run.failed", "session.error"]),
              gt(observations.occurredAt, hourAgo),
            ),
          ),
      ]);

    return ok(
      {
        items: page.map((item) => publicActivityItem(item)),
        summary: {
          online_adapters: onlineAdapters?.value ?? 0,
          active_sessions: activeSessions?.value ?? 0,
          queued_deliveries: queuedDeliveries?.value ?? 0,
          failures_last_hour: recentFailures?.value ?? 0,
        },
      },
      undefined,
      {
        next_cursor:
          hasMore && last
            ? encodeCursor({ occurred_at_ms: last._time, sort_key: last._sort })
            : null,
      },
    );
  });
}

function publicActivityItem(item: ActivityItem): JsonObject {
  const copy: JsonObject = { ...item };
  delete copy._time;
  delete copy._sort;
  return copy;
}

function observationStatus(type: string): string {
  if (type.endsWith(".failed") || type.endsWith(".error")) return "failed";
  if (type.endsWith(".completed")) return "completed";
  if (type.endsWith(".started")) return "running";
  return "observed";
}
