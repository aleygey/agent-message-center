import { POST as createIntervention } from "@/app/api/v1/interventions/route";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { sessions } from "@/db/schema";
import {
  ApiError,
  objectValue,
  ok,
  optionalString,
  readJsonObject,
  requiredString,
  withApi,
  type JsonObject,
} from "@/lib/http-api";
import { parseStoredJson } from "@/lib/message-center";

/**
 * A small, user-facing send endpoint. The intervention route remains the
 * canonical writer so queueing, expiry, idempotency and the D1 batch stay in
 * one implementation.
 */
export async function POST(request: Request): Promise<Response> {
  return withApi(request, async ({ requestId }) => {
    const body = await readJsonObject(request);
    const sessionId = requiredString(body, "session_id", { max: 128 });
    const text = requiredString(body, "text", { max: 65_536 });
    if (new TextEncoder().encode(text).byteLength > 65_536) {
      throw new ApiError(413, "MESSAGE_TOO_LARGE", "Task text must not exceed 65,536 UTF-8 bytes");
    }
    const source = optionalString(body, "source", { max: 256 }) ?? "console";
    const idempotencyKey = optionalString(body, "idempotency_key", { max: 256 });

    const [session] = await getDb()
      .select({ capabilitiesJson: sessions.capabilitiesJson })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!session) {
      throw new ApiError(404, "SESSION_NOT_FOUND", "Target session was not found");
    }
    const capabilities = parseStoredJson(session.capabilitiesJson);
    if (!Array.isArray(capabilities) || !capabilities.includes("intervention.enqueue_next")) {
      throw new ApiError(
        409,
        "SESSION_NOT_CONTROLLABLE",
        "Target session does not accept queued tasks",
      );
    }

    const headers = new Headers({
      accept: "application/json",
      "content-type": "application/json",
      "x-request-id": requestId,
    });
    forwardHeader(request, headers, "authorization");
    forwardHeader(request, headers, "x-api-key");
    forwardHeader(request, headers, "idempotency-key");

    const upstream = await createIntervention(
      new Request(new URL("/api/v1/interventions", request.url), {
        method: "POST",
        headers,
        body: JSON.stringify({
          session_id: sessionId,
          source,
          mode: "enqueue_next",
          expect: "applied",
          fallback: "reject",
          content: { type: "text", text },
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        }),
      }),
    );
    const payload: unknown = await upstream.json();
    if (!upstream.ok) {
      return Response.json(payload, { status: upstream.status });
    }

    const envelope = objectValue(payload, "intervention_response");
    const data = objectValue(envelope.data, "intervention_response.data");
    const intervention = requiredObject(data, "intervention");
    const delivery = requiredObject(data, "delivery");
    const meta = envelope.meta === undefined ? undefined : objectValue(envelope.meta, "meta");

    return ok(
      {
        message: {
          intervention_id: intervention.id,
          session_id: intervention.session_id,
          text,
          source: intervention.source,
          status: intervention.status,
          created_at: intervention.created_at,
        },
        intervention: {
          id: intervention.id,
          session_id: intervention.session_id,
          status: intervention.status,
          mode: intervention.mode,
          expect: intervention.expect,
        },
        delivery: {
          id: delivery.id,
          status: delivery.status,
          attempt: delivery.attempt,
        },
      },
      { status: upstream.status },
      meta,
    );
  });
}

function forwardHeader(source: Request, target: Headers, name: string): void {
  const value = source.headers.get(name);
  if (value) target.set(name, value);
}

function requiredObject(parent: JsonObject, key: string): JsonObject {
  const value = parent[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(502, "INVALID_INTERNAL_RESPONSE", `Missing ${key} in intervention response`);
  }
  return value;
}
