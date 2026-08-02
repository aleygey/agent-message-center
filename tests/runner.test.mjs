import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentMessageRunner } from "../runtime/runner-daemon.mjs";

test("runner leases assignments and starts the matching adapter plugin", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "amc-runner-test-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let connectionId = "";
  const reports = [];
  const heartbeats = [];
  const instance = {
    id: "agi_01",
    platform: "opencode",
    mode: "managed",
    workspace: stateDir,
    discovery_policy: "managed_only",
    desired_state: "running",
    config: { hostname: "127.0.0.1", port: 4097 },
  };
  const client = {
    async registerRunner(payload) {
      connectionId = payload.connection_id;
      return { runner: { id: "runr_01" } };
    },
    async assignments() {
      return { runner_connection_id: connectionId, agent_instances: [instance] };
    },
    async reportInstance(id, report) {
      reports.push({ id, ...report });
      return {};
    },
    async heartbeatRunner(id, heartbeat) {
      heartbeats.push({ id, ...heartbeat });
      return {};
    },
    async listAdapters() {
      return { adapters: [{ id: "adp_01", metadata: { agent_instance_id: instance.id } }] };
    },
  };
  const state = { nativeRunnerId: "native-runner-01", runnerId: null, connectionId: null };
  const stateStore = {
    filePath: path.join(stateDir, "state.json"),
    async load() { return structuredClone(state); },
    async update(mutator) { await mutator(state); return structuredClone(state); },
    snapshot() { return structuredClone(state); },
    async flush() {},
  };
  let spawnCall;
  const spawnImpl = (command, args, options) => {
    spawnCall = { command, args, options };
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = (signal) => {
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit("exit", 0, signal);
      });
      return true;
    };
    return child;
  };
  const registry = {
    adapterForPlatform(platform) {
      return platform === "opencode"
        ? { resolvedEntry: "/plugins/opencode/main.mjs" }
        : null;
    },
  };
  const runner = new AgentMessageRunner({
    centerUrl: "http://center.test",
    stateDir,
    client,
    stateStore,
    registry,
    spawnImpl,
    nodeBinary: "/usr/bin/node",
    logger: { info() {}, warn() {}, error() {} },
  });
  await runner.start();
  assert.equal(runner.runnerId, "runr_01");
  assert.equal(runner.reconcileTimer.hasRef(), true);
  assert.equal(runner.heartbeatTimer.hasRef(), true);
  assert.equal(spawnCall.command, "/usr/bin/node");
  assert.deepEqual(spawnCall.args, ["/plugins/opencode/main.mjs"]);
  assert.equal(spawnCall.options.env.AGENT_INSTANCE_ID, "agi_01");
  assert.equal(spawnCall.options.env.OPENCODE_DISCOVERY_POLICY, "managed_only");
  assert.equal(spawnCall.options.env.OPENCODE_PORT, "4097");
  assert.ok(reports.some((report) => report.runtime_state === "running"));
  assert.ok(heartbeats.some((heartbeat) =>
    heartbeat.instances.some((item) => item.id === "agi_01" && item.adapter_id === "adp_01")
  ));
  await runner.stop();
  assert.ok(reports.some((report) => report.runtime_state === "stopped"));
});
