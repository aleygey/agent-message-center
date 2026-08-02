#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * Zero-dependency Agent Message Center adapter example.
 *
 * This example simulates the native Agent Host. Replace `applyDelivery()` with
 * OpenCode/Codex/Claude Code API or hook calls, then translate native events to
 * observations in the same way shown below.
 */

const BASE_URL = (process.env.BASE_URL || "http://localhost:3000").replace(/\/$/u, "");
const API_KEY = process.env.API_KEY || "";
const ADAPTER_NAME = process.env.ADAPTER_NAME || "Example Adapter";
const PLATFORM = process.env.PLATFORM || "custom";
const NATIVE_INSTANCE_ID = process.env.NATIVE_INSTANCE_ID || "example-local";
const NATIVE_SESSION_ID = process.env.NATIVE_SESSION_ID || "example-session";
const WORKSPACE = process.env.WORKSPACE || process.cwd();
const RUN_ONCE = process.env.RUN_ONCE === "1";
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 2_000);

const state = {
  adapterId: "",
  connectionId: "",
  sessionId: "",
  sessionState: "idle",
  runId: null,
  sequence: 0,
  stopping: false,
};
const acknowledgedDeliveries = new Set();

function log(message, data) {
  const suffix = data === undefined ? "" : ` ${JSON.stringify(data)}`;
  process.stdout.write(`[adapter-example] ${message}${suffix}\n`);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function makeLocalId(prefix) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function api(path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`${method} ${path} returned non-JSON (${response.status}): ${text}`);
    }
  }

  if (!response.ok) {
    const error = payload?.error;
    const code = error?.code || `HTTP_${response.status}`;
    const message = error?.message || response.statusText;
    throw new Error(`${method} ${path} failed: ${code}: ${message}`);
  }
  return payload?.data ?? payload;
}

async function registerAdapter() {
  const result = await api("/api/v1/adapters", {
    method: "POST",
    body: {
      name: ADAPTER_NAME,
      platform: PLATFORM,
      native_instance_id: NATIVE_INSTANCE_ID,
      adapter_contract_version: "1.0",
      native_api_version: "example-1.0",
      capabilities: [
        "delivery.poll",
        "intervention.enqueue_next",
        "intervention.steer_current",
        "observe.lifecycle",
        "observe.messages",
        "observe.tools",
      ],
      limits: {
        max_inline_bytes: 65_536,
        concurrent_runs_per_session: 1,
      },
      metadata: { example: true },
      lease_ttl_seconds: 45,
    },
  });

  const adapter = result.adapter;
  state.adapterId = adapter.id;
  state.connectionId = adapter.connection_id;
  log("adapter registered", {
    adapter_id: state.adapterId,
    heartbeat_interval_seconds: result.server?.heartbeat_interval_seconds,
  });
}

async function registerSession() {
  const result = await api("/api/v1/sessions", {
    method: "POST",
    body: {
      adapter_id: state.adapterId,
      native_session_id: NATIVE_SESSION_ID,
      name: "Example Agent Session",
      workspace: WORKSPACE,
      state: "idle",
      capabilities: [
        "intervention.enqueue_next",
        "intervention.steer_current",
        "observe.lifecycle",
        "observe.messages",
        "observe.tools",
      ],
      metadata: { example: true },
      lease_ttl_seconds: 45,
    },
  });

  state.sessionId = result.session.id;
  state.sequence = result.session.last_sequence || 0;
  log("session registered", {
    session_id: state.sessionId,
    address: result.session.address,
  });
}

async function heartbeat() {
  await api(`/api/v1/adapters/${encodeURIComponent(state.adapterId)}/heartbeat`, {
    method: "POST",
    body: {
      connection_id: state.connectionId,
      lease_ttl_seconds: 45,
      sessions: [
        {
          session_id: state.sessionId,
          state: state.sessionState,
          current_run_id: state.runId,
          last_sequence: state.sequence,
        },
      ],
    },
  });
}

async function publishObservation(type, payload, options = {}) {
  state.sequence += 1;
  const idempotencyKey = `${state.sessionId}:${state.sequence}`;
  const result = await api("/api/v1/observations", {
    method: "POST",
    body: {
      idempotency_key: idempotencyKey,
      adapter_id: state.adapterId,
      session_id: state.sessionId,
      run_id: options.runId ?? state.runId,
      sequence: state.sequence,
      type,
      payload,
      causation_id: options.causationId ?? null,
      intervention_id: options.interventionId ?? null,
      transient: options.transient ?? false,
      occurred_at: new Date().toISOString(),
    },
  });
  return result.observation;
}

async function publishOutcome(delivery, intervention, status, detail = {}) {
  const idempotencyKey = `${delivery.id}:${status}`;
  const result = await api("/api/v1/outcomes", {
    method: "POST",
    body: {
      idempotency_key: idempotencyKey,
      intervention_id: intervention.id,
      delivery_id: delivery.id,
      adapter_id: state.adapterId,
      session_id: state.sessionId,
      run_id: state.runId,
      status,
      applied_at:
        status === "applied_to_current_run" ? "before_model_step" : "next_turn_queue",
      evidence_id: `${state.runId}:${state.sequence}`,
      detail,
      occurred_at: new Date().toISOString(),
    },
  });
  return result.outcome;
}

async function acknowledge(delivery, status, error) {
  const result = await api(`/api/v1/deliveries/${encodeURIComponent(delivery.id)}/ack`, {
    method: "POST",
    body: {
      lease_token: delivery.lease_token,
      status,
      run_id: state.runId,
      ...(error
        ? {
            error: {
              code: error.code || "NATIVE_API_ERROR",
              message: error.message || String(error),
            },
          }
        : {}),
    },
  });
  acknowledgedDeliveries.add(delivery.id);
  return result;
}

async function applyDelivery(item) {
  const delivery = item.delivery ?? item;
  const intervention = item.intervention;
  if (!intervention) {
    throw Object.assign(new Error("Poll response did not include intervention"), {
      code: "INVALID_DELIVERY",
    });
  }

  // In a real Adapter, this is where the native Agent API/Hook/CLI is called.
  state.runId =
    intervention.mode === "steer_current" && intervention.expected_run_id
      ? intervention.expected_run_id
      : makeLocalId("run");
  state.sessionState = "active";
  await acknowledge(delivery, "accepted");

  await publishObservation(
    "run.started",
    { summary: "Example adapter started a simulated Agent run" },
    { interventionId: intervention.id, causationId: intervention.id },
  );
  await publishObservation(
    "user.message.created",
    {
      content: intervention.content,
      source: intervention.source,
      delivery_id: delivery.id,
    },
    { interventionId: intervention.id, causationId: intervention.id },
  );

  const outcomeStatus =
    intervention.mode === "steer_current"
      ? "applied_to_current_run"
      : "scheduled_for_next_turn";
  await publishOutcome(delivery, intervention, outcomeStatus, {
    simulated: true,
    note: "Replace this block with the native Agent platform call",
  });

  await publishObservation(
    "assistant.message.completed",
    {
      summary: "Example adapter completed the simulated intervention",
      text: "This is a simulated Agent response from examples/adapter-client.mjs.",
    },
    { interventionId: intervention.id, causationId: intervention.id },
  );
  await publishObservation(
    "run.completed",
    { status: "completed", simulated: true },
    { interventionId: intervention.id, causationId: intervention.id },
  );

  log("delivery applied", {
    delivery_id: delivery.id,
    intervention_id: intervention.id,
    outcome: outcomeStatus,
  });
  state.sessionState = "idle";
  state.runId = null;
  await heartbeat();
}

async function pollDeliveries() {
  const query = new URLSearchParams({ limit: "10", lease_seconds: "30" });
  const result = await api(
    `/api/v1/adapters/${encodeURIComponent(state.adapterId)}/deliveries?${query}`,
  );
  return result.deliveries ?? [];
}

async function main() {
  await registerAdapter();
  await registerSession();
  await heartbeat();

  const heartbeatTimer = setInterval(() => {
    heartbeat().catch((error) => log("heartbeat failed", { message: error.message }));
  }, 15_000);

  process.once("SIGINT", () => {
    state.stopping = true;
  });
  process.once("SIGTERM", () => {
    state.stopping = true;
  });

  try {
    do {
      const deliveries = await pollDeliveries();
      for (const item of deliveries) {
        try {
          await applyDelivery(item);
        } catch (error) {
          const delivery = item.delivery ?? item;
          log("delivery failed", { delivery_id: delivery.id, message: error.message });
          if (!acknowledgedDeliveries.has(delivery.id)) {
            try {
              await acknowledge(delivery, "failed", error);
            } catch (ackError) {
              log("failure ACK failed", { message: ackError.message });
            }
          }
        }
      }
      if (!RUN_ONCE && !state.stopping) await sleep(POLL_INTERVAL_MS);
    } while (!RUN_ONCE && !state.stopping);
  } finally {
    clearInterval(heartbeatTimer);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    log("fatal", { message: error.message });
    process.exitCode = 1;
  });
}
