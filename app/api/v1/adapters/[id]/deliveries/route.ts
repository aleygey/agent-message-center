import { and, asc, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { adapters, deliveries, interventions } from "@/db/schema";
import { ApiError, makeId, ok, queryInteger, withApi } from "@/lib/http-api";
import {
  DEFAULT_DELIVERY_LEASE_SECONDS,
  deliveryView,
  interventionView,
} from "@/lib/message-center";
import { drainRoutingJobsBestEffort } from "@/lib/routing-worker";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id: adapterId } = await context.params;
    const url = new URL(request.url);
    const limit = queryInteger(url, "limit", 10, { min: 1, max: 50 });
    const leaseSeconds = queryInteger(
      url,
      "lease_seconds",
      DEFAULT_DELIVERY_LEASE_SECONDS,
      { min: 5, max: 300 },
    );
    const now = Date.now();
    const db = getDb();
    const [adapter] = await db
      .select()
      .from(adapters)
      .where(eq(adapters.id, adapterId))
      .limit(1);
    if (!adapter) throw new ApiError(404, "ADAPTER_NOT_FOUND", "Adapter was not found");
    if (adapter.leaseExpiresAt <= now) {
      throw new ApiError(
        409,
        "ADAPTER_LEASE_EXPIRED",
        "Adapter must renew its heartbeat before polling deliveries",
      );
    }
    // Delivery polling is the steady local heartbeat that also advances
    // AgentInstance routing retries after a managed Session becomes ready.
    await drainRoutingJobsBestEffort();

    const expiredInterventions = await db
      .select({ id: interventions.id })
      .from(interventions)
      .where(
        and(
          lte(interventions.expiresAt, now),
          inArray(interventions.status, ["queued", "leased", "accepted"]),
        ),
      )
      .limit(500);
    if (expiredInterventions.length) {
      const ids = expiredInterventions.map((row) => row.id);
      await db
        .update(interventions)
        .set({ status: "expired", updatedAt: now })
        .where(inArray(interventions.id, ids));
      await db
        .update(deliveries)
        .set({
          status: "expired",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            inArray(deliveries.interventionId, ids),
            inArray(deliveries.status, ["queued", "leased"]),
          ),
        );
    }

    const released = await db
      .update(deliveries)
      .set({
        status: "queued",
        leaseToken: null,
        leaseExpiresAt: null,
        availableAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(deliveries.adapterId, adapterId),
          eq(deliveries.status, "leased"),
          lte(deliveries.leaseExpiresAt, now),
        ),
      )
      .returning({ interventionId: deliveries.interventionId });
    if (released.length) {
      await db
        .update(interventions)
        .set({ status: "queued", updatedAt: now })
        .where(
          and(
            inArray(
              interventions.id,
              released.map((row) => row.interventionId),
            ),
            eq(interventions.status, "leased"),
          ),
        );
    }

    const candidates = await db
      .select({ delivery: deliveries, intervention: interventions })
      .from(deliveries)
      .innerJoin(interventions, eq(deliveries.interventionId, interventions.id))
      .where(
        and(
          eq(deliveries.adapterId, adapterId),
          eq(deliveries.status, "queued"),
          lte(deliveries.availableAt, now),
          gt(interventions.expiresAt, now),
        ),
      )
      .orderBy(desc(interventions.priority), asc(deliveries.createdAt))
      .limit(limit);

    const claimed = [];
    for (const candidate of candidates) {
      const leaseToken = makeId("lease");
      const [delivery] = await db
        .update(deliveries)
        .set({
          status: "leased",
          attempt: sql`${deliveries.attempt} + 1`,
          leaseToken,
          leaseExpiresAt: now + leaseSeconds * 1000,
          updatedAt: now,
        })
        .where(
          and(
            eq(deliveries.id, candidate.delivery.id),
            eq(deliveries.status, "queued"),
            lte(deliveries.availableAt, now),
          ),
        )
        .returning();
      if (!delivery) continue;
      await db
        .update(interventions)
        .set({ status: "leased", updatedAt: now })
        .where(
          and(
            eq(interventions.id, delivery.interventionId),
            eq(interventions.status, "queued"),
          ),
        );
      claimed.push({
        delivery: deliveryView(delivery),
        intervention: interventionView({ ...candidate.intervention, status: "leased", updatedAt: now }),
      });
    }

    return ok({ deliveries: claimed }, undefined, {
      polled_at: new Date(now).toISOString(),
      lease_seconds: leaseSeconds,
    });
  });
}
