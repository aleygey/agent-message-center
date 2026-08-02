import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ClaudeCodeMessageCenterAdapter,
  interventionText,
} from "../adapters/claude-code/adapter.mjs";
import { loadClaudeCodeAdapterConfig } from "../adapters/claude-code/config.mjs";

const testRoot = path.join(os.tmpdir(), "agent-message-center-tests");
const testWorkspace = path.join(testRoot, "workspace", "project");

test("Claude Code config uses a managed session and Runner metadata", () => {
  const workspace = testWorkspace;
  const config = loadClaudeCodeAdapterConfig({
    AGENT_MSG_CENTER_URL: "http://127.0.0.1:3000/",
    CLAUDE_WORKSPACE: workspace,
    CLAUDE_MODEL: "claude-sonnet",
    AGENT_INSTANCE_ID: "agi_1",
  }, testRoot);
  assert.equal(config.messageCenterUrl, "http://127.0.0.1:3000");
  assert.equal(config.workspace, workspace);
  assert.equal(config.model, "claude-sonnet");
  assert.equal(config.agentInstanceId, "agi_1");
  assert.equal(interventionText({ type: "text", text: "hello" }), "hello");
  assert.equal(interventionText({ type: "file", url: "x" }), null);
});

test("Claude Code delivery resumes native state and publishes messages, tools, lifecycle and outcome", async () => {
  const center = new FakeCenter();
  const executor = new FakeExecutor();
  const stateStore = new MemoryStateStore();
  const adapter = new ClaudeCodeMessageCenterAdapter({
    config: testConfig(),
    messageCenter: center,
    executor,
    stateStore,
    logger: silentLogger,
    now: () => 1_780_000_000_000,
  });
  await adapter.initialize();
  const item = deliveryItem(center.session.id);

  const result = await adapter.applyDelivery(item);

  assert.equal(result.status, "scheduled_for_next_turn");
  assert.equal(executor.calls.length, 1);
  assert.equal(executor.calls[0].prompt, "inspect the repository");
  assert.equal(executor.calls[0].resumeSessionId, null);
  assert.equal(stateStore.snapshot().claudeSessionId, "claude-session-1");
  assert.equal(center.acks.length, 1);
  assert.equal(center.acks[0].body.status, "accepted");
  assert.equal(center.outcomes.length, 1);
  assert.equal(center.outcomes[0].status, "scheduled_for_next_turn");
  assert.deepEqual(center.observations.map((item) => item.type), [
    "user.message.created",
    "run.started",
    "assistant.message.completed",
    "tool.call.started",
    "tool.call.completed",
    "run.completed",
  ]);
  assert.deepEqual(center.observations.map((item) => item.sequence), [1, 2, 3, 4, 5, 6]);
  assert.equal(center.observations[2].payload.text, "I will inspect it.");
  assert.equal(center.observations[3].payload.tool, "Bash");

  const second = deliveryItem(center.session.id, {
    deliveryId: "dvy_2",
    interventionId: "int_2",
    text: "continue",
  });
  await adapter.applyDelivery(second);
  assert.equal(executor.calls[1].resumeSessionId, "claude-session-1");
});

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function testConfig() {
  return {
    messageCenterUrl: "http://center.test",
    messageCenterApiKey: "",
    claudeBinary: "claude",
    nativeInstanceId: "claude:test",
    agentInstanceId: "agi_test",
    workspace: testWorkspace,
    statePath: path.join(testRoot, "not-used.json"),
    sessionName: "Claude Code Test",
    initialClaudeSessionId: null,
    model: null,
    permissionMode: "default",
    maxTurns: 20,
    heartbeatIntervalMs: 15_000,
    deliveryPollIntervalMs: 2_000,
    deliveryLeaseSeconds: 30,
    busyRetryMs: 250,
    maxInlineBytes: 65_536,
  };
}

function deliveryItem(sessionId, {
  deliveryId = "dvy_1",
  interventionId = "int_1",
  text = "inspect the repository",
} = {}) {
  return {
    delivery: { id: deliveryId, session_id: sessionId, lease_token: `lease-${deliveryId}` },
    intervention: {
      id: interventionId,
      session_id: sessionId,
      source: "test",
      mode: "enqueue_next",
      fallback: "reject",
      content: { type: "text", text },
    },
  };
}

class FakeExecutor {
  constructor() { this.calls = []; }
  async run(options) {
    this.calls.push({ prompt: options.prompt, resumeSessionId: options.resumeSessionId });
    const sessionId = "claude-session-1";
    await options.onEvent({ type: "system", subtype: "init", session_id: sessionId });
    await options.onEvent({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_1",
        content: [
          { type: "text", text: "I will inspect it." },
          { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "pwd" } },
        ],
      },
    });
    await options.onEvent({
      type: "user",
      session_id: sessionId,
      message: { content: [{ type: "tool_result", tool_use_id: "tool_1", content: "ok" }] },
    });
    const result = {
      type: "result",
      subtype: "success",
      session_id: sessionId,
      duration_ms: 10,
      num_turns: 1,
      total_cost_usd: 0.01,
    };
    await options.onEvent(result);
    return { exitCode: 0, signal: null, events: [], result, sessionId, stderr: "" };
  }
  stop() {}
}

class FakeCenter {
  constructor() {
    this.acks = [];
    this.outcomes = [];
    this.observations = [];
    this.session = null;
  }
  async registerAdapter(body) {
    this.adapter = { id: "adp_claude", ...body };
    return { adapter: this.adapter };
  }
  async registerSession(body) {
    this.session = { id: "ses_claude", last_sequence: 0, ...body };
    return { session: this.session };
  }
  async heartbeat() { return {}; }
  async pollDeliveries() { return []; }
  async acknowledgeDelivery(id, body) {
    this.acks.push({ id, body });
    return {};
  }
  async publishOutcome(body) {
    this.outcomes.push(body);
    return {};
  }
  async publishObservation(body) {
    this.observations.push(body);
    return {};
  }
}

class MemoryStateStore {
  constructor() {
    this.data = {
      version: 1,
      profileId: "profile-1",
      adapterId: null,
      connectionId: null,
      centerSessionId: null,
      logicalSessionId: "managed:profile-1",
      claudeSessionId: null,
      sequence: 0,
      deliveries: {},
    };
  }
  async load() { return this.snapshot(); }
  snapshot() { return structuredClone(this.data); }
  async update(mutator) { await mutator(this.data); return this.snapshot(); }
  async flush() {}
}
