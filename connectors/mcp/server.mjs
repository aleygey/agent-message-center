#!/usr/bin/env node

import readline from "node:readline";
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_INFO = { name: "agent-message-center", version: "0.3.0" };
const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

export const TOOLS = [
  {
    name: "list_agent_sessions",
    title: "List agent sessions",
    description: "List Agent sessions currently registered with the local message center.",
    inputSchema: {
      type: "object",
      properties: {
        platform: { type: "string", description: "Optional platform filter, for example opencode or codex." },
        state: { type: "string", description: "Optional session state filter." },
        controllable_only: {
          type: "boolean",
          default: true,
          description: "Return only sessions that currently declare intervention.enqueue_next.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "send_to_agent",
    title: "Send task to agent",
    description: "Queue a text task for a registered Agent session. Returns immediately with a message id that can be checked later.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", minLength: 1, description: "Session id returned by list_agent_sessions." },
        message: { type: "string", minLength: 1, maxLength: 65536 },
        source: { type: "string", maxLength: 256, default: "mcp" },
        idempotency_key: {
          type: "string",
          maxLength: 256,
          description: "Stable id for safe retries of the same source event.",
        },
      },
      required: ["session_id", "message"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_message_status",
    title: "Get message status",
    description: "Read queue, delivery and application status for a message previously queued with send_to_agent. Agent completion appears in recent activity.",
    inputSchema: {
      type: "object",
      properties: { message_id: { type: "string", minLength: 1 } },
      required: ["message_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "get_recent_agent_activity",
    title: "Get recent agent activity",
    description: "Read recent message, run and tool events from the message center.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "publish_agent_event",
    title: "Publish event",
    description: "Publish a CloudEvents-compatible external event. Optionally target a session immediately; otherwise configured message-center automations may route it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", maxLength: 128 },
        type: { type: "string", minLength: 1, maxLength: 160 },
        source: { type: "string", minLength: 1, maxLength: 512, default: "mcp://client" },
        subject: { type: "string", maxLength: 512 },
        data: { type: "object", additionalProperties: true },
        target_session_id: { type: "string", description: "When supplied, data.text is queued to this session." },
        idempotency_key: { type: "string", maxLength: 256 },
      },
      required: ["type", "data"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export class MessageCenterClient {
  constructor({ baseUrl, apiKey, fetchImpl = fetch }) {
    this.baseUrl = new URL(baseUrl || "http://127.0.0.1:3000");
    this.apiKey = apiKey || "";
    this.fetchImpl = fetchImpl;
  }

  async request(pathname, init = {}) {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    if (init.body) headers.set("content-type", "application/json");
    if (this.apiKey) headers.set("authorization", `Bearer ${this.apiKey}`);
    const response = await this.fetchImpl(new URL(pathname, this.baseUrl), { ...init, headers });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message = payload?.error?.message || `${response.status} ${response.statusText}`;
      const error = new Error(message);
      error.code = payload?.error?.code || "MESSAGE_CENTER_ERROR";
      throw error;
    }
    return payload?.data ?? payload;
  }

  async listSessions(args = {}) {
    const limit = boundedInteger(args.limit, 50, 1, 100, "limit");
    const query = new URLSearchParams({ limit: String(limit) });
    if (optionalString(args.state, "state")) query.set("state", args.state.trim());
    const [sessionData, adapterData] = await Promise.all([
      this.request(`/api/v1/sessions?${query}`),
      this.request("/api/v1/adapters?limit=100"),
    ]);
    const adapterById = new Map((adapterData?.adapters || []).map((item) => [item.id, item]));
    const requestedPlatform = optionalString(args.platform, "platform")?.toLowerCase();
    if (args.controllable_only !== undefined && typeof args.controllable_only !== "boolean") {
      throw new Error("controllable_only must be a boolean");
    }
    const controllableOnly = args.controllable_only ?? true;
    const sessions = (sessionData?.sessions || [])
      .map((session) => {
        const adapter = adapterById.get(session.adapter_id);
        const capabilities = Array.isArray(session.capabilities) ? session.capabilities : [];
        return {
          id: session.id,
          name: session.name || session.id,
          platform: adapter?.platform || "custom",
          state: session.state,
          workspace: session.workspace || null,
          capabilities,
          can_receive_tasks: capabilities.includes("intervention.enqueue_next"),
          updated_at: session.updated_at || null,
        };
      })
      .filter((session) => !requestedPlatform || session.platform.toLowerCase() === requestedPlatform)
      .filter((session) => !controllableOnly || session.can_receive_tasks);
    return { sessions };
  }

  async send(args = {}) {
    const sessionId = requiredString(args.session_id, "session_id");
    const message = requiredString(args.message, "message", 65_536);
    if (Buffer.byteLength(message, "utf8") > 65_536) {
      throw new Error("message must not exceed 65,536 UTF-8 bytes");
    }
    const source = optionalString(args.source, "source", 256) || "mcp";
    const idempotencyKey = optionalString(args.idempotency_key, "idempotency_key", 256);
    const payload = { session_id: sessionId, text: message, source };
    if (idempotencyKey) payload.idempotency_key = idempotencyKey;
    const data = await this.request("/api/v1/send", {
      method: "POST",
      body: JSON.stringify(payload),
      headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : undefined,
    });
    return {
      message_id: data?.message?.intervention_id || data?.intervention?.id,
      session_id: data?.message?.session_id || sessionId,
      status: data?.delivery?.status || data?.intervention?.status || "queued",
      delivery_id: data?.delivery?.id || null,
    };
  }

  async status(args = {}) {
    const messageId = requiredString(args.message_id, "message_id");
    return this.request(`/api/v1/interventions/${encodeURIComponent(messageId)}`);
  }

  async activity(args = {}) {
    const limit = boundedInteger(args.limit, 30, 1, 100, "limit");
    const query = new URLSearchParams({ limit: String(limit) });
    const sessionId = optionalString(args.session_id, "session_id");
    if (sessionId) query.set("session_id", sessionId);
    return this.request(`/api/v1/activity?${query}`);
  }

  async publishEvent(args = {}) {
    const type = requiredString(args.type, "type", 160);
    const source = optionalString(args.source, "source", 512) || "mcp://client";
    if (!args.data || typeof args.data !== "object" || Array.isArray(args.data)) {
      throw new Error("data must be an object");
    }
    const id = optionalString(args.id, "id", 128);
    const subject = optionalString(args.subject, "subject", 512);
    const targetSessionId = optionalString(args.target_session_id, "target_session_id", 128);
    const idempotencyKey = optionalString(args.idempotency_key, "idempotency_key", 256);
    return this.request("/api/v1/events", {
      method: "POST",
      body: JSON.stringify({
        specversion: "1.0",
        ...(id ? { id } : {}),
        type,
        source,
        ...(subject ? { subject } : {}),
        data: args.data,
        ...(targetSessionId ? { target: { type: "session", session_id: targetSessionId } } : {}),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }),
    });
  }
}

export function createMcpDispatcher(client) {
  return async function dispatch(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    const id = Object.hasOwn(request, "id") ? request.id : null;
    const method = request.method;

    if (typeof method !== "string") return jsonRpcError(id, -32600, "Invalid Request");
    if (method.startsWith("notifications/")) return null;

    try {
      if (method === "initialize") {
        const requested = request.params?.protocolVersion;
        return jsonRpcResult(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.has(requested) ? requested : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: "List sessions before sending. Use the returned session id as the destination. Reuse idempotency_key only when retrying the same source event.",
        });
      }
      if (method === "ping") return jsonRpcResult(id, {});
      if (method === "tools/list") return jsonRpcResult(id, { tools: TOOLS });
      if (method === "tools/call") {
        const name = requiredString(request.params?.name, "name");
        const args = request.params?.arguments || {};
        let result;
        if (name === "list_agent_sessions") result = await client.listSessions(args);
        else if (name === "send_to_agent") result = await client.send(args);
        else if (name === "get_message_status") result = await client.status(args);
        else if (name === "get_recent_agent_activity") result = await client.activity(args);
        else if (name === "publish_agent_event") result = await client.publishEvent(args);
        else throw Object.assign(new Error(`Unknown tool: ${name}`), { code: "UNKNOWN_TOOL" });
        return jsonRpcResult(id, toolResult(result));
      }
      return jsonRpcError(id, -32601, "Method not found");
    } catch (error) {
      return jsonRpcResult(id, {
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        isError: true,
        _meta: { code: error?.code || "TOOL_ERROR" },
      });
    }
  };
}

function toolResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function requiredString(value, name, max = 512) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  const normalized = value.trim();
  if (normalized.length > max) throw new Error(`${name} is too long`);
  return normalized;
}

function optionalString(value, name, max = 512) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  const normalized = value.trim();
  if (normalized.length > max) throw new Error(`${name} is too long`);
  return normalized || null;
}

function boundedInteger(value, fallback, min, max, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

async function runStdio() {
  const client = new MessageCenterClient({
    baseUrl: process.env.AGENT_MSG_CENTER_URL || process.env.BASE_URL,
    apiKey: process.env.AGENT_MSG_CENTER_API_KEY || process.env.API_KEY,
  });
  const dispatch = createMcpDispatcher(client);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify(jsonRpcError(null, -32700, "Parse error"))}\n`);
      continue;
    }
    const response = await dispatch(request);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runStdio().catch((error) => {
    process.stderr.write(`[agent-message-center-mcp] ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
}
