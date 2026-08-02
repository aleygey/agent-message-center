import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { deliveries, interventions } from "@/db/schema";
import {
  ApiError,
  enumValue,
  integerValue,
  jsonObjectField,
  ok,
  optionalString,
  readJsonObject,
  withApi,
} from "@/lib/http-api";
import {
  DELIVERY_ACK_STATUSES,
  deliveryView,
  interventionView,
} from "@/lib/message-center";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context): Promise<Response> {
  return withApi(request, async () => {
    const { id } = await context.params;
    const body = await readJsonObject(request);
    const status = enumValue(body, "status", DELIVERY_ACK_STATUSES);
    const leaseToken = requiredLeaseToken(body);
    const runId = optionalString(body, "run_id", { max: 256 });
    const retryAfterMs = integerValue(body, "retry_after_ms", 1000, {
      min: 0,
      max: 3_600_000,
    });
    const error = jsonObjectField(body, "error");
    const errorCode = optionalString(error, "code", { max: 128 });
    const errorMessage = optionalString(error, "message", { max: 2048 });
    const now = Date.now();
    const db = getDb();
    const [existing] = await db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, id))
      .limit(1);
    if (!existing) throw new ApiError(404, "DELIVERY_NOT_FOUND", "Delivery was not found");
    if (existing.status === "accepted" && status === "accepted") {
      const [intervention] = await db
        .select()
        .from(interventions)
        .where(eq(interventions.id, existing.interventionId))
        .limit(1);
      return ok(
        {
          delivery: deliveryView(existing),
          intervention: interventionView(intervention),
        },
        { status: 200 },
        { replayed: true },
      );
    }
    if (existing.status !== "leased" || existing.leaseToken !== leaseToken) {
      throw new ApiError(409, "LEASE_MISMATCH", "Delivery is not held by this lease token");
    }
    if (!existing.leaseExpiresAt || existing.leaseExpiresAt <= now) {
      throw new ApiError(409, "LEASE_EXPIRED", "Delivery lease has expired");
    }

    const nextDeliveryStatus = status === "accepted" ? "accepted" : status === "retry" ? "queued" : "failed";
    const [delivery] = await db
      .update(deliveries)
      .set({
        status: nextDeliveryStatus,
        leaseToken: null,
        leaseExpiresAt: null,
        acceptedAt: status === "accepted" ? now : existing.acceptedAt,
        availableAt: status === "retry" ? now + retryAfterMs : existing.availableAt,
        lastErrorCode: status === "accepted" ? null : errorCode,
        lastErrorMessage: status === "accepted" ? null : errorMessage,
        updatedAt: now,
      })
      .where(
        and(
          eq(deliveries.id, id),
          eq(deliveries.status, "leased"),
          eq(deliveries.leaseToken, leaseToken),
        ),
      )
      .returning();
    if (!delivery) throw new ApiError(409, "LEASE_LOST", "Delivery lease is no longer active");

    const interventionStatus = status === "accepted" ? "accepted" : status === "retry" ? "queued" : "failed";
    const [intervention] = await db
      .update(interventions)
      .set({ status: interventionStatus, updatedAt: now })
      .where(eq(interventions.id, delivery.interventionId))
      .returning();

    return ok({
      delivery: deliveryView(delivery),
      intervention: interventionView(intervention),
      run_id: runId,
    });
  });
}

function requiredLeaseToken(body: import("@/lib/http-api").JsonObject): string {
  const value = body.lease_token;
  if (typeof value !== "string" || !value.trim()) {
    throw new ApiError(400, "VALIDATION_ERROR", "lease_token is required");
  }
  if (value.length > 128) throw new ApiError(400, "VALIDATION_ERROR", "lease_token is too long");
  return value.trim();
}
