import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import {
  CodexAppServerClient,
  CodexMessageCenterAdapter,
  createInitialCodexState,
  detectCodexBinary,
  loadCodexAdapterConfig,
} from "../adapters/codex/index.mjs";

const testRoot = path.join(os.tmpdir(), "agent-message-center-tests");
const testWorkspace = path.join(testRoot, "workspace", "project");
const testCodexHome = path.join(testRoot, "codex-home");

test("stdio JSONL client initializes, correlates requests, and emits notifications", async () => {
  const child = new FakeChild((message, process) => {
    if (message.method === "initialize") {
      process.sendChunked({
        id: message.id,
        result: {
          userAgent: "Codex Desktop/0.146.0-test (test)",
          codexHome: testCodexHome,
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
    }
    if (message.method === "thread/list") {
      process.send({ id: message.id, result: { data: [], nextCursor: null, backwardsCursor: null } });
      process.send({
        method: "thread/status/changed",
        params: { threadId: "thr_1", status: { type: "idle" } },
        emittedAtMs: 1_000,
      });
    }
  });
  const client = new CodexAppServerClient({ childProcess: child, requestTimeoutMs: 1_000 });
  const notifications = [];
  client.on("notification", (message) => notifications.push(message));

  const initialized = await client.start();
  const listed = await client.request("thread/list", { limit: 10 });

  assert.equal(initialized.codexHome, testCodexHome);
  assert.deepEqual(listed.data, []);
  assert.equal(child.received[0].method, "initialize");
  assert.deepEqual(child.received[0].params.capabilities, {
    experimentalApi: true,
    requestAttestation: false,
  });
  assert.equal(child.received[1].method, "initialized");
  assert.equal(notifications[0].method, "thread/status/changed");
});

test("binary detection prefers CODEX_BIN, then the Codex app bundle, then PATH", () => {
  assert.equal(detectCodexBinary({ CODEX_BIN: "/custom/codex" }), "/custom/codex");
  assert.equal(
    detectCodexBinary({}, { exists: (candidate) => candidate === "/app/codex", appBinary: "/app/codex" }),
    "/app/codex",
  );
  assert.equal(detectCodexBinary({}, { exists: () => false }), "codex");
});

test("message center environment variables configure the adapter", () => {
  const config = loadCodexAdapterConfig(
    {
      AGENT_MSG_CENTER_URL: "http://127.0.0.1:4310/",
      AGENT_MSG_CENTER_API_KEY: "center-secret",
      CODEX_BIN: "/custom/codex",
    },
    testWorkspace,
  );
  assert.equal(config.messageCenterUrl, "http://127.0.0.1:4310");
  assert.equal(config.messageCenterApiKey, "center-secret");
});

test("reconcile discovers historical threads but creates one controlled managed target", async () => {
  const historical = thread("desktop-history", { status: "notLoaded", source: "vscode" });
  const managed = thread("adapter-managed", { status: "idle", source: { custom: "app-server" } });
  const app = new FakeAppServer({ threads: [historical], newManagedThread: managed });
  const center = new FakeMessageCenter();
  const adapter = new CodexMessageCenterAdapter({
    config: testConfig(),
    appServer: app,
    messageCenter: center,
    stateStore: new MemoryStateStore(),
    logger: silentLogger,
  });

  await adapter.initialize();

  assert.deepEqual(
    app.requests.slice(0, 3).map(({ method }) => method),
    ["thread/list", "thread/start", "thread/name/set"],
  );
  assert.equal(center.sessions.size, 2);
  assert.equal(center.sessionFor("desktop-history").metadata.control, "discovery_only");
  assert.equal(
    center.sessionFor("desktop-history").capabilities.includes("intervention.enqueue_next"),
    false,
  );
  assert.deepEqual(center.sessionFor("desktop-history").capabilities, ["session.state.report"]);
  assert.equal(center.sessionFor("adapter-managed").metadata.control, "adapter_managed");
  assert.equal(
    center.sessionFor("adapter-managed").capabilities.includes("intervention.enqueue_next"),
    true,
  );
  assert.equal(adapter.managedThreadIds.has("adapter-managed"), true);

  await adapter.allowThread("desktop-history");
  assert.equal(center.sessionFor("desktop-history").metadata.control, "explicit_allowlist");
  assert.equal(
    center.sessionFor("desktop-history").capabilities.includes("intervention.enqueue_next"),
    true,
  );
});

test("historical discovery-only session rejects delivery without touching Codex", async () => {
  const historical = thread("desktop-history", { status: "notLoaded" });
  const managed = thread("adapter-managed", { status: "idle" });
  const { adapter, app, center } = await initializedAdapter({
    threads: [historical, managed],
    managedThreadIds: ["adapter-managed"],
  });
  app.requests.length = 0;
  const target = center.sessionFor("desktop-history");

  const result = await adapter.applyDelivery(deliveryItem(target.id));

  assert.deepEqual(result, { status: "failed", code: "THREAD_NOT_AUTHORIZED" });
  assert.equal(app.requests.length, 0);
  assert.equal(center.acks.at(-1).body.status, "failed");
  assert.equal(center.acks.at(-1).body.error.code, "THREAD_NOT_AUTHORIZED");
});

test("notLoaded managed thread is resumed before turn/start and publishes ACK plus outcome", async () => {
  const managed = thread("adapter-managed", { status: "notLoaded" });
  const { adapter, app, center } = await initializedAdapter({
    threads: [managed],
    managedThreadIds: ["adapter-managed"],
  });
  app.threadReadStatus = "notLoaded";
  app.resumeStatus = "idle";
  app.requests.length = 0;
  const target = center.sessionFor("adapter-managed");

  const result = await adapter.applyDelivery(deliveryItem(target.id));

  assert.deepEqual(app.requests.map(({ method }) => method), [
    "thread/read",
    "thread/resume",
    "turn/start",
  ]);
  assert.equal(result.status, "scheduled_for_next_turn");
  assert.equal(center.acks.at(-1).body.status, "accepted");
  assert.equal(center.outcomes.at(-1).status, "scheduled_for_next_turn");
  assert.equal(center.outcomes.at(-1).run_id, "turn-owned-1");
  assert.equal(app.requests.at(-1).params.input[0].text, "inspect the migration first");
});

test("active thread retries unless the adapter owns the exact expected turn", async () => {
  const managed = thread("adapter-managed", { status: "active" });
  const { adapter, app, center } = await initializedAdapter({
    threads: [managed],
    managedThreadIds: ["adapter-managed"],
  });
  app.threadReadStatus = "active";
  app.requests.length = 0;
  const target = center.sessionFor("adapter-managed");
  const item = deliveryItem(target.id, {
    mode: "steer_current",
    expected_run_id: "desktop-owned-turn",
  });

  const result = await adapter.applyDelivery(item);

  assert.equal(result.status, "retry");
  assert.equal(result.code, "CODEX_THREAD_ACTIVE");
  assert.deepEqual(app.requests.map(({ method }) => method), ["thread/read"]);
  assert.equal(center.acks.at(-1).body.status, "retry");
});

test("steer_current uses turn/steer only for an adapter-owned active turn", async () => {
  const managed = thread("adapter-managed", { status: "active" });
  const { adapter, app, center } = await initializedAdapter({
    threads: [managed],
    managedThreadIds: ["adapter-managed"],
  });
  app.threadReadStatus = "active";
  adapter.ownedTurns.set("adapter-managed", {
    turnId: "turn-owned-1",
    interventionId: "int_previous",
  });
  app.requests.length = 0;
  const target = center.sessionFor("adapter-managed");

  const result = await adapter.applyDelivery(deliveryItem(target.id, {
    mode: "steer_current",
    expected_run_id: "turn-owned-1",
  }));

  assert.equal(result.status, "applied_to_current_run");
  assert.deepEqual(app.requests.map(({ method }) => method), ["thread/read", "turn/steer"]);
  assert.equal(app.requests.at(-1).params.expectedTurnId, "turn-owned-1");
  assert.equal(center.outcomes.at(-1).status, "applied_to_current_run");
});

test("redelivered native application is finalized from the ledger without duplicate turn/start", async () => {
  const managed = thread("adapter-managed", { status: "idle" });
  const { adapter, app, center } = await initializedAdapter({
    threads: [managed],
    managedThreadIds: ["adapter-managed"],
  });
  app.threadReadStatus = "idle";
  app.resumeStatus = "idle";
  const target = center.sessionFor("adapter-managed");
  const item = deliveryItem(target.id);

  await adapter.applyDelivery(item);
  app.requests.length = 0;
  item.delivery.lease_token = "lease-redelivery";
  const replay = await adapter.applyDelivery(item);

  assert.deepEqual(replay, { status: "scheduled_for_next_turn", replayed: true });
  assert.equal(app.requests.length, 0);
  assert.equal(center.acks.at(-1).body.lease_token, "lease-redelivery");
});

test("turn and item notifications become ordered observations without raw reasoning", async () => {
  const managed = thread("adapter-managed", { status: "idle" });
  const { adapter, center } = await initializedAdapter({
    threads: [managed],
    managedThreadIds: ["adapter-managed"],
  });

  await adapter.handleNotification(notification("turn/started", {
    threadId: "adapter-managed",
    turn: { id: "turn-7", status: "inProgress", startedAt: 10 },
  }, 1_000));
  await adapter.handleNotification(notification("item/completed", {
    threadId: "adapter-managed",
    turnId: "turn-7",
    item: {
      type: "reasoning",
      id: "reason-1",
      summary: ["Checked the migration"],
      content: ["private chain of thought must not be exported"],
    },
  }, 1_001));
  await adapter.handleNotification(notification("item/completed", {
    threadId: "adapter-managed",
    turnId: "turn-7",
    item: { type: "agentMessage", id: "msg-1", text: "Done", phase: "final_answer" },
  }, 1_002));
  await adapter.handleNotification(notification("turn/completed", {
    threadId: "adapter-managed",
    turn: { id: "turn-7", status: "completed", completedAt: 11, durationMs: 1_000 },
  }, 1_003));

  assert.deepEqual(center.observations.map(({ type }) => type), [
    "run.started",
    "reasoning.summary",
    "assistant.message.completed",
    "run.completed",
  ]);
  assert.deepEqual(center.observations.map(({ sequence }) => sequence), [1, 2, 3, 4]);
  assert.deepEqual(center.observations[1].payload, {
    native_item_id: "reason-1",
    summary: ["Checked the migration"],
  });
  assert.doesNotMatch(JSON.stringify(center.observations), /private chain of thought/u);
});

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function testConfig(overrides = {}) {
  return {
    messageCenterUrl: "http://message-center.test",
    messageCenterApiKey: "",
    codexBinary: "codex",
    workspace: testWorkspace,
    statePath: path.join(testRoot, "not-used.json"),
    threadAllowlist: [],
    managedThreadName: "Agent Message Center Test",
    approvalPolicy: "never",
    sandbox: "workspace-write",
    heartbeatIntervalMs: 15_000,
    reconcileIntervalMs: 30_000,
    deliveryPollIntervalMs: 2_000,
    deliveryLeaseSeconds: 30,
    busyRetryMs: 250,
    requestTimeoutMs: 1_000,
    threadPageSize: 100,
    maxThreads: 1_000,
    includeDeltas: false,
    ...overrides,
  };
}

async function initializedAdapter({ threads, managedThreadIds = [], allowlist = [] }) {
  const app = new FakeAppServer({ threads });
  const center = new FakeMessageCenter();
  const state = createInitialCodexState();
  for (const threadId of managedThreadIds) state.managedThreads[threadId] = { createdAt: "test" };
  const adapter = new CodexMessageCenterAdapter({
    config: testConfig({ threadAllowlist: allowlist }),
    appServer: app,
    messageCenter: center,
    stateStore: new MemoryStateStore(state),
    logger: silentLogger,
    now: () => 10_000,
  });
  await adapter.initialize();
  return { adapter, app, center };
}

function thread(id, { status = "idle", source = "vscode" } = {}) {
  return {
    id,
    sessionId: id,
    preview: `Preview for ${id}`,
    ephemeral: false,
    modelProvider: "openai",
    status: { type: status, ...(status === "active" ? { activeFlags: [] } : {}) },
    cwd: "/workspace/project",
    cliVersion: "0.146.0-test",
    source,
    name: null,
  };
}

function deliveryItem(sessionId, interventionOverrides = {}) {
  return {
    delivery: {
      id: `dvy_${Math.random().toString(16).slice(2)}`,
      session_id: sessionId,
      lease_token: "lease-current",
    },
    intervention: {
      id: `int_${Math.random().toString(16).slice(2)}`,
      session_id: sessionId,
      source: "test",
      mode: "enqueue_next",
      expect: "applied",
      fallback: "reject",
      content: { type: "text", text: "inspect the migration first" },
      expires_at: "2099-01-01T00:00:00.000Z",
      ...interventionOverrides,
    },
  };
}

function notification(method, params, emittedAtMs) {
  return { method, params, emittedAtMs };
}

class MemoryStateStore {
  constructor(initial = createInitialCodexState()) {
    this.data = structuredClone(initial);
  }

  async load() {
    return this.snapshot();
  }

  snapshot() {
    return structuredClone(this.data);
  }

  async update(mutator) {
    return mutator(this.data);
  }

  async flush() {}
}

class FakeMessageCenter {
  constructor() {
    this.sessions = new Map();
    this.sessionsByNative = new Map();
    this.acks = [];
    this.outcomes = [];
    this.observations = [];
    this.heartbeats = [];
    this.deliveryQueue = [];
  }

  async registerAdapter(body) {
    this.adapterBody = body;
    return { adapter: { id: body.id || "adp_codex", connection_id: body.connection_id } };
  }

  async registerSession(body) {
    const previous = this.sessionsByNative.get(body.native_session_id);
    const value = {
      ...body,
      id: previous?.id || `ses_${body.native_session_id}`,
      last_sequence: previous?.last_sequence || 0,
    };
    this.sessions.set(value.id, value);
    this.sessionsByNative.set(body.native_session_id, value);
    return { session: value };
  }

  sessionFor(nativeId) {
    return this.sessionsByNative.get(nativeId);
  }

  async heartbeat(adapterId, body) {
    this.heartbeats.push({ adapterId, body });
    return {};
  }

  async pollDeliveries() {
    return this.deliveryQueue.splice(0);
  }

  async acknowledgeDelivery(id, body) {
    this.acks.push({ id, body });
    return {};
  }

  async publishOutcome(body) {
    this.outcomes.push(body);
    return { outcome: body };
  }

  async publishObservation(body) {
    this.observations.push(body);
    const session = this.sessions.get(body.session_id);
    if (session) session.last_sequence = Math.max(session.last_sequence || 0, body.sequence);
    return { observation: body };
  }
}

class FakeAppServer extends EventEmitter {
  constructor({ threads = [], newManagedThread = thread("managed-created") } = {}) {
    super();
    this.threads = new Map(threads.map((value) => [value.id, structuredClone(value)]));
    this.newManagedThread = structuredClone(newManagedThread);
    this.requests = [];
    this.threadReadStatus = null;
    this.resumeStatus = "idle";
  }

  async start() {
    return {
      userAgent: "Codex Desktop/0.146.0-test (test)",
      codexHome: testCodexHome,
      platformFamily: "unix",
      platformOs: "linux",
    };
  }

  async stop() {}

  async request(method, params) {
    this.requests.push({ method, params });
    if (method === "thread/list") {
      return {
        data: [...this.threads.values()].map((value) => structuredClone(value)),
        nextCursor: null,
      };
    }
    if (method === "thread/read") {
      const value = structuredClone(this.threads.get(params.threadId));
      if (!value) throw new Error("thread not found");
      if (this.threadReadStatus) value.status = { type: this.threadReadStatus, activeFlags: [] };
      return { thread: value };
    }
    if (method === "thread/start") {
      const value = structuredClone(this.newManagedThread);
      this.threads.set(value.id, value);
      return { thread: value };
    }
    if (method === "thread/name/set") {
      const value = this.threads.get(params.threadId);
      if (value) value.name = params.name;
      return {};
    }
    if (method === "thread/resume") {
      const value = structuredClone(this.threads.get(params.threadId));
      value.status = { type: this.resumeStatus, ...(this.resumeStatus === "active" ? { activeFlags: [] } : {}) };
      this.threads.set(value.id, value);
      return { thread: value };
    }
    if (method === "turn/start") {
      return {
        turn: {
          id: "turn-owned-1",
          status: "inProgress",
          items: [],
          startedAt: 10,
        },
      };
    }
    if (method === "turn/steer") return { turnId: params.expectedTurnId };
    throw new Error(`Unexpected fake app-server request: ${method}`);
  }
}

class FakeChild extends EventEmitter {
  constructor(onMessage) {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.killed = false;
    this.received = [];
    this.buffer = "";
    this.onMessage = onMessage;
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.buffer += String(chunk);
        for (;;) {
          const newline = this.buffer.indexOf("\n");
          if (newline === -1) break;
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          if (line) {
            const message = JSON.parse(line);
            this.received.push(message);
            this.onMessage(message, this);
          }
        }
        callback();
      },
    });
  }

  send(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  sendChunked(message) {
    const line = `${JSON.stringify(message)}\n`;
    const middle = Math.floor(line.length / 2);
    this.stdout.write(line.slice(0, middle));
    this.stdout.write(line.slice(middle));
  }
}
