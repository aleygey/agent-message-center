import { createHash } from "node:crypto";
import { MessageCenterClient } from "../../runtime/adapter-client.mjs";

export function defineConnector(definition) {
  if (!definition || typeof definition !== "object") {
    throw new TypeError("connector definition must be an object");
  }
  if (typeof definition.receive !== "function" && typeof definition.start !== "function") {
    throw new TypeError("connector receive or start hook is required");
  }
  return Object.freeze({ type: "connector", ...definition });
}

export class ConnectorPluginRuntime {
  constructor({ centerUrl, apiKey = "", fetchImpl = globalThis.fetch } = {}) {
    this.client = new MessageCenterClient({ baseUrl: centerUrl, apiKey, fetchImpl });
  }

  send({ sessionId, text, source, idempotencyKey }) {
    return this.client.request("/api/v1/send", {
      method: "POST",
      body: {
        session_id: sessionId,
        text,
        source,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
    });
  }

  publishEvent({ id, source, type, subject, data = {}, targetSessionId, extensions = {}, idempotencyKey }) {
    return this.client.request("/api/v1/events", {
      method: "POST",
      body: {
        specversion: "1.0",
        ...(id ? { id } : {}),
        source,
        type,
        ...(subject ? { subject } : {}),
        data,
        ...(targetSessionId
          ? { target: { type: "session", session_id: targetSessionId } }
          : {}),
        extensions,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
    });
  }

  listEvents({ sessionId, type, origin, limit = 100 } = {}) {
    const query = new URLSearchParams({ limit: String(limit) });
    if (sessionId) query.set("session_id", sessionId);
    if (type) query.set("type", type);
    if (origin) query.set("origin", origin);
    return this.client.request(`/api/v1/events?${query}`);
  }
}

export function makeIdempotencyKey(namespace, ...parts) {
  const prefix = String(namespace || "connector").trim().replace(/[^a-zA-Z0-9_.:-]/gu, "-");
  const digest = createHash("sha256").update(parts.map(String).join("\u0000")).digest("hex").slice(0, 40);
  return `${prefix}:${digest}`;
}
