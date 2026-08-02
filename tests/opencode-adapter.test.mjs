import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MessageCenterClient } from "../runtime/adapter-client.mjs";
import {
  OpenCodeAdapter,
  eventSessionId,
  interventionText,
  normalizeSessionState,
} from "../adapters/opencode/adapter.mjs";
import {
  OpenCodeClient,
  SseDecoder,
  createOpenCodeId,
} from "../adapters/opencode/opencode-client.mjs";
import { loadOpenCodeAdapterConfig } from "../adapters/opencode/config.mjs";
import { ManagedOpenCodeProcess } from "../adapters/opencode/process-supervisor.mjs";
import { AtomicJsonLedger } from "../adapters/opencode/state-store.mjs";

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const testRoot = path.join(os.tmpdir(), "agent-message-center-tests");

test("OpenCode protocol helpers preserve native semantics", () => {
  assert.equal(normalizeSessionState({ type: "busy" }), "active");
  assert.equal(normalizeSessionState({ type: "retry" }), "waiting");
  assert.equal(normalizeSessionState({ type: "idle" }), "idle");
  assert.equal(interventionText({ type: "text", text: "hello" }), "hello");
  assert.equal(interventionText({ type: "file", url: "x" }), null);
  assert.equal(
    eventSessionId({ properties: { part: { sessionID: "ses_native" } } }),
    "ses_native",
  );
  assert.match(createOpenCodeId("msg", 1_750_000_000_000), /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u);
  const centerWorkspace = path.join(testRoot, "center-workspace");
  const centerConfig = loadOpenCodeAdapterConfig(
    {
      AGENT_MSG_CENTER_URL: "http://127.0.0.1:3000/",
      AGENT_MSG_CENTER_API_KEY: "center-key",
      WORKSPACE: centerWorkspace,
      OPENCODE_URL: "http://127.0.0.1:4096/",
    },
    testRoot,
  );
  assert.equal(centerConfig.messageCenterUrl, "http://127.0.0.1:3000");
  assert.equal(centerConfig.messageCenterApiKey, "center-key");
  assert.equal(centerConfig.workspace, centerWorkspace);
  assert.equal(centerConfig.mode, "attach");

  const messages = [];
  const decoder = new SseDecoder((message) => messages.push(message));
  decoder.push("event: update\r\nid: evt_1\r\ndata: {\"one\":1}\r\n");
  decoder.push("data: continued\r\n\r\n");
  assert.deepEqual(messages, [
    { event: "update", id: "evt_1", data: '{"one":1}\ncontinued' },
  ]);
});

test("managed process starts opencode serve and waits for authenticated health", async (t) => {
  const fixture = fileURLToPath(
    new URL("fixtures/opencode/fake-server.mjs", import.meta.url),
  );
  const manager = new ManagedOpenCodeProcess({
    binary: process.execPath,
    prefixArgs: [fixture],
    password: "managed-secret",
    startupTimeoutMs: 5_000,
    logger: quietLogger,
  });
  t.after(() => manager.stop());

  const connection = await manager.start();
  assert.equal(manager.running, true);
  const client = new OpenCodeClient(connection);
  assert.deepEqual(await client.health(), { healthy: true, version: "fixture-1.0" });
  await manager.stop();
  assert.equal(manager.running, false);
});

test("managed adapter creates and registers a workspace session automatically", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "amc-opencode-managed-"));
  const opencode = await createFakeOpenCode({ workspace, sessions: [] });
  const center = await createFakeMessageCenter();
  t.after(async () => {
    await Promise.all([opencode.close(), center.close()]);
  });
  const adapter = makeAdapter({
    workspace,
    mode: "managed",
    opencodeUrl: opencode.url,
    messageCenterUrl: center.url,
  });

  await adapter.initialize();
  assert.equal(opencode.state.createRequests.length, 1);
  assert.equal(opencode.state.createRequests[0].directory, workspace);
  assert.equal(center.state.sessions.length, 1);
  assert.equal(center.state.sessions[0].native_session_id, "ses_created");
  assert.equal(Object.keys(adapter.snapshot().sessions).length, 1);
});

test("adapter discovers sessions, retries busy delivery, submits when idle, and maps SSE", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "amc-opencode-attach-"));
  const nativeSession = {
    id: "ses_native_1",
    projectID: "prj_1",
    directory: workspace,
    title: "Adapter integration",
    version: "1.15.13",
    time: { created: Date.now(), updated: Date.now() },
  };
  const opencode = await createFakeOpenCode({ workspace, sessions: [nativeSession] });
  const center = await createFakeMessageCenter();
  const adapter = makeAdapter({
    workspace,
    mode: "attach",
    opencodeUrl: opencode.url,
    messageCenterUrl: center.url,
    intervals: 60_000,
  });
  t.after(async () => {
    await adapter.stop();
    await Promise.all([opencode.close(), center.close()]);
  });

  await adapter.start();
  await waitFor(() => opencode.state.eventStreams.size === 1);
  assert.equal(center.state.adapters.length, 1);
  assert.equal(center.state.sessions.length, 1);
  assert.ok(center.state.heartbeats.length >= 1);
  const centerSessionId = center.state.sessions[0].id;

  opencode.emit({
    directory: workspace,
    payload: {
      type: "message.updated",
      properties: {
        info: {
          id: "msg_manual_user",
          sessionID: nativeSession.id,
          role: "user",
          time: { created: Date.now() },
        },
      },
    },
  });
  opencode.emit({
    directory: workspace,
    payload: {
      type: "session.status",
      properties: { sessionID: nativeSession.id, status: { type: "busy" } },
    },
  });
  await waitFor(() => adapter.snapshot().sessions[nativeSession.id]?.state === "active");

  center.enqueueDelivery({
    delivery: {
      id: "dvy_1",
      session_id: centerSessionId,
      lease_token: "lease_1",
    },
    intervention: {
      id: "int_1",
      session_id: centerSessionId,
      mode: "enqueue_next",
      fallback: "reject",
      content: { type: "text", text: "Run the queued task" },
    },
  });
  await adapter.pollDeliveriesOnce();
  assert.equal(center.state.acks.at(-1).status, "retry");
  assert.equal(opencode.state.prompts.length, 0);

  opencode.emit({
    directory: workspace,
    payload: {
      type: "session.idle",
      properties: { sessionID: nativeSession.id },
    },
  });
  await waitFor(() => adapter.snapshot().sessions[nativeSession.id]?.state === "idle");
  await adapter.pollDeliveriesOnce();

  assert.equal(opencode.state.prompts.length, 1);
  assert.equal(opencode.state.prompts[0].body.parts[0].text, "Run the queued task");
  assert.match(opencode.state.prompts[0].body.messageID, /^msg_/u);
  assert.equal(center.state.acks.at(-1).status, "accepted");
  assert.equal(center.state.outcomes.length, 1);
  assert.equal(center.state.outcomes[0].status, "scheduled_for_next_turn");

  const nativeMessageId = opencode.state.prompts[0].body.messageID;
  opencode.emit({
    directory: workspace,
    payload: {
      type: "message.updated",
      properties: {
        info: {
          id: nativeMessageId,
          sessionID: nativeSession.id,
          role: "user",
          time: { created: Date.now() },
        },
      },
    },
  });
  opencode.emit({
    directory: workspace,
    payload: {
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_tool_1",
          sessionID: nativeSession.id,
          messageID: "msg_assistant_1",
          type: "tool",
          tool: "bash",
          state: { status: "running", input: { command: "pwd" }, time: { start: Date.now() } },
        },
      },
    },
  });
  await waitFor(() => center.state.observations.some((item) => item.type === "tool.call.started"));
  // publishObservation is visible to the fake center before the serialized
  // ledger has durably removed the item. Wait for the persisted contract,
  // because the assertion below deliberately reads the state file.
  await waitFor(async () => {
    const persisted = JSON.parse(await readFile(adapter.ledger.filePath, "utf8"));
    return persisted.observationOutbox.length === 0;
  });

  const types = center.state.observations.map((item) => item.type);
  assert.ok(types.includes("user.message.created"));
  assert.ok(types.includes("run.started"));
  assert.ok(types.includes("run.completed"));
  assert.ok(types.includes("tool.call.started"));
  const correlated = center.state.observations.find(
    (item) => item.type === "user.message.created" && item.payload.info.id === nativeMessageId,
  );
  assert.equal(correlated.intervention_id, "int_1");

  const stored = JSON.parse(await readFile(adapter.ledger.filePath, "utf8"));
  assert.equal(stored.deliveries.dvy_1.acknowledged, true);
  assert.equal(stored.deliveries.dvy_1.outcomeReported, true);
  assert.deepEqual(stored.observationOutbox, []);
});

function makeAdapter({ workspace, mode, opencodeUrl, messageCenterUrl, intervals = 10_000 }) {
  const statePath = path.join(workspace, `state-${mode}.json`);
  return new OpenCodeAdapter({
    messageCenter: new MessageCenterClient({ baseUrl: messageCenterUrl }),
    opencode: new OpenCodeClient({ baseUrl: opencodeUrl }),
    ledger: new AtomicJsonLedger(statePath),
    config: {
      mode,
      workspace,
      heartbeatIntervalMs: intervals,
      reconcileIntervalMs: intervals,
      deliveryPollIntervalMs: intervals,
      deliveryLeaseSeconds: 30,
      busyRetryMs: 1,
    },
    logger: quietLogger,
  });
}

async function createFakeOpenCode({ workspace, sessions }) {
  const state = {
    sessions: [...sessions],
    statuses: Object.fromEntries(sessions.map((session) => [session.id, { type: "idle" }])),
    messages: new Map(),
    prompts: [],
    createRequests: [],
    eventStreams: new Set(),
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "GET" && url.pathname === "/global/health") {
      return json(response, 200, { healthy: true, version: "1.15.13" });
    }
    if (request.method === "GET" && url.pathname === "/project") {
      return json(response, 200, [{ id: "prj_1", worktree: workspace }]);
    }
    if (request.method === "GET" && url.pathname === "/session") {
      return json(
        response,
        200,
        state.sessions.filter((session) => !url.searchParams.get("directory") || session.directory === url.searchParams.get("directory")),
      );
    }
    if (request.method === "POST" && url.pathname === "/session") {
      const body = await bodyJson(request);
      const created = {
        id: "ses_created",
        projectID: "prj_1",
        directory: url.searchParams.get("directory") || workspace,
        title: body.title || "New session",
        version: "1.15.13",
        time: { created: Date.now(), updated: Date.now() },
      };
      state.createRequests.push({ directory: created.directory, body });
      state.sessions.push(created);
      state.statuses[created.id] = { type: "idle" };
      return json(response, 200, created);
    }
    if (request.method === "GET" && url.pathname === "/session/status") {
      return json(response, 200, state.statuses);
    }
    if (request.method === "GET" && url.pathname === "/global/event") {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(`data: ${JSON.stringify({ payload: { type: "server.connected", properties: {} } })}\n\n`);
      state.eventStreams.add(response);
      request.once("close", () => state.eventStreams.delete(response));
      return;
    }
    const messageMatch = url.pathname.match(/^\/session\/([^/]+)\/message\/([^/]+)$/u);
    if (request.method === "GET" && messageMatch) {
      const message = state.messages.get(messageMatch[2]);
      return message ? json(response, 200, message) : json(response, 404, { message: "not found" });
    }
    const promptMatch = url.pathname.match(/^\/session\/([^/]+)\/prompt_async$/u);
    if (request.method === "POST" && promptMatch) {
      const body = await bodyJson(request);
      state.prompts.push({ sessionId: promptMatch[1], directory: url.searchParams.get("directory"), body });
      state.messages.set(body.messageID, {
        info: {
          id: body.messageID,
          sessionID: promptMatch[1],
          role: "user",
          time: { created: Date.now() },
        },
        parts: body.parts,
      });
      response.writeHead(204).end();
      return;
    }
    json(response, 404, { message: "unknown fake OpenCode route" });
  });
  const listening = await listen(server);
  return {
    ...listening,
    state,
    emit(event) {
      const payload = event?.payload ?? event;
      if (payload?.type === "session.status") {
        state.statuses[payload.properties.sessionID] = payload.properties.status;
      }
      if (payload?.type === "session.idle") {
        state.statuses[payload.properties.sessionID] = { type: "idle" };
      }
      for (const stream of state.eventStreams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
    },
    async close() {
      for (const stream of state.eventStreams) stream.end();
      await listening.close();
    },
  };
}

async function createFakeMessageCenter() {
  const state = {
    adapters: [],
    sessions: [],
    heartbeats: [],
    deliveryQueue: [],
    acks: [],
    observations: [],
    outcomes: [],
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "POST" && url.pathname === "/api/v1/adapters") {
      const body = await bodyJson(request);
      state.adapters.push(body);
      return wrapped(response, 201, {
        adapter: { ...body, id: "adp_test", connection_id: "conn_test" },
        server: { heartbeat_interval_seconds: 15 },
      });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/sessions") {
      const body = await bodyJson(request);
      let session = state.sessions.find((item) => item.native_session_id === body.native_session_id);
      if (!session) {
        session = { ...body, id: `ses_center_${state.sessions.length + 1}`, last_sequence: 0 };
        state.sessions.push(session);
      } else {
        Object.assign(session, body);
      }
      return wrapped(response, session.id ? 200 : 201, { session });
    }
    if (request.method === "POST" && /^\/api\/v1\/adapters\/[^/]+\/heartbeat$/u.test(url.pathname)) {
      const body = await bodyJson(request);
      state.heartbeats.push(body);
      return wrapped(response, 200, { adapter: { id: "adp_test" }, sessions_updated: body.sessions.length });
    }
    if (request.method === "GET" && /^\/api\/v1\/adapters\/[^/]+\/deliveries$/u.test(url.pathname)) {
      const deliveries = state.deliveryQueue.splice(0, 10);
      return wrapped(response, 200, { deliveries });
    }
    const ackMatch = url.pathname.match(/^\/api\/v1\/deliveries\/([^/]+)\/ack$/u);
    if (request.method === "POST" && ackMatch) {
      const body = await bodyJson(request);
      state.acks.push({ deliveryId: ackMatch[1], ...body });
      if (body.status === "retry") {
        const original = state.lastDelivery;
        state.deliveryQueue.push({
          delivery: { ...original.delivery, lease_token: "lease_2" },
          intervention: original.intervention,
        });
      }
      return wrapped(response, 200, { delivery: { id: ackMatch[1], status: body.status } });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/observations") {
      const body = await bodyJson(request);
      state.observations.push(body);
      return wrapped(response, 201, { observation: { ...body, id: `obs_${state.observations.length}` } });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/outcomes") {
      const body = await bodyJson(request);
      state.outcomes.push(body);
      return wrapped(response, 201, { outcome: { ...body, id: `out_${state.outcomes.length}` } });
    }
    json(response, 404, { error: { code: "NOT_FOUND", message: "unknown fake center route" } });
  });
  const listening = await listen(server);
  return {
    ...listening,
    state,
    enqueueDelivery(item) {
      state.lastDelivery = item;
      state.deliveryQueue.push(item);
    },
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function wrapped(response, status, data) {
  json(response, status, { data });
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function waitFor(predicate, { timeoutMs = 3_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail("Timed out waiting for asynchronous adapter state");
}
