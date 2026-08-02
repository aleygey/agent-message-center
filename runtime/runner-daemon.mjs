import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RunnerClient } from "./runner-client.mjs";
import { RunnerStateStore } from "./runner-state.mjs";
import { loadPluginRegistry } from "./plugin-registry.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER_VERSION = "0.2.0";

export class AgentMessageRunner {
  constructor({
    centerUrl = "http://127.0.0.1:3000",
    apiKey = "",
    name = os.hostname(),
    stateDir,
    pollIntervalMs = 2_000,
    heartbeatIntervalMs = 15_000,
    client,
    stateStore,
    registry,
    spawnImpl = spawn,
    nodeBinary = process.execPath,
    logger = console,
  } = {}) {
    if (!stateDir && !stateStore) throw new TypeError("stateDir is required");
    this.centerUrl = String(centerUrl).replace(/\/+$/u, "");
    this.apiKey = apiKey;
    this.name = name;
    this.stateDir = path.resolve(stateDir || path.dirname(stateStore.filePath));
    this.pollIntervalMs = pollIntervalMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.client = client || new RunnerClient({ baseUrl: this.centerUrl, apiKey });
    this.stateStore = stateStore || new RunnerStateStore(path.join(this.stateDir, "runner-state.json"));
    this.registryPromise = registry ? Promise.resolve(registry) : loadPluginRegistry();
    this.spawnImpl = spawnImpl;
    this.nodeBinary = nodeBinary;
    this.logger = logger;
    this.processes = new Map();
    this.statuses = new Map();
    this.restartState = new Map();
    this.stopping = false;
    this.reconcileTimer = null;
    this.heartbeatTimer = null;
  }

  async initialize() {
    await mkdir(path.join(this.stateDir, "instances"), { recursive: true });
    const state = await this.stateStore.load();
    this.connectionId = randomUUID();
    const result = await this.client.registerRunner({
      native_runner_id: state.nativeRunnerId,
      name: this.name,
      os: process.platform,
      arch: process.arch,
      version: RUNNER_VERSION,
      capabilities: ["agent.start", "agent.stop", "plugin.adapter", "plugin.connector"],
      metadata: { hostname: os.hostname(), root: this.stateDir },
      connection_id: this.connectionId,
      lease_ttl_seconds: 45,
    });
    this.runnerId = result.runner.id;
    await this.stateStore.update((draft) => {
      draft.runnerId = this.runnerId;
      draft.connectionId = this.connectionId;
    });
    await this.reconcile();
    await this.heartbeat();
    return { runnerId: this.runnerId, connectionId: this.connectionId };
  }

  async start() {
    await this.initialize();
    this.reconcileTimer = setInterval(() => {
      this.reconcile().catch((error) => this.logger.error?.(`[runner] reconcile failed: ${error.message}`));
    }, this.pollIntervalMs);
    this.heartbeatTimer = setInterval(() => {
      this.heartbeat().catch((error) => this.logger.error?.(`[runner] heartbeat failed: ${error.message}`));
    }, this.heartbeatIntervalMs);
    this.logger.info?.(`[runner] online as ${this.runnerId} (${this.name})`);
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this.reconcileTimer);
    clearInterval(this.heartbeatTimer);
    const stops = [...this.processes.keys()].map((id) => this.stopInstance(id));
    await Promise.allSettled(stops);
    await this.stateStore.flush();
  }

  async runOnce() {
    await this.initialize();
    await this.reconcile();
    await this.heartbeat();
  }

  async reconcile() {
    if (!this.runnerId || this.stopping) return;
    const result = await this.client.assignments(this.runnerId);
    if (result.runner_connection_id !== this.connectionId) {
      throw new Error("runner connection was replaced by another process");
    }
    const assignments = result.agent_instances || [];
    const assignedIds = new Set(assignments.map((item) => item.id));
    for (const instanceId of this.processes.keys()) {
      if (!assignedIds.has(instanceId)) await this.stopInstance(instanceId);
    }
    for (const instance of assignments) {
      if (instance.desired_state === "running") {
        const current = this.processes.get(instance.id);
        const fingerprint = assignmentFingerprint(instance);
        if (current && current.fingerprint !== fingerprint) {
          await this.stopInstance(instance.id);
        }
        const retry = this.restartState.get(instance.id);
        if (!this.processes.has(instance.id) && (!retry || retry.retryAt <= Date.now())) {
          await this.startInstance(instance);
        }
      } else if (this.processes.has(instance.id)) {
        await this.stopInstance(instance.id);
      } else {
        this.statuses.set(instance.id, { runtime_state: "stopped", adapter_id: null, error: null });
      }
    }
  }

  async heartbeat() {
    if (!this.runnerId) return;
    await this.#refreshAdapterIds();
    return this.client.heartbeatRunner(this.runnerId, {
      connection_id: this.connectionId,
      lease_ttl_seconds: 45,
      instances: [...this.statuses.entries()].map(([id, status]) => ({ id, ...status })),
    });
  }

  async startInstance(instance) {
    const registry = await this.registryPromise;
    const plugin = registry.adapterForPlatform(instance.platform);
    if (!plugin || plugin.resolvedEntry.startsWith("builtin:")) {
      await this.#setStatus(instance.id, "error", null, `No Adapter Plugin for ${instance.platform}`);
      return;
    }
    try {
      if (!(await stat(instance.workspace)).isDirectory()) throw new Error("workspace is not a directory");
    } catch {
      await this.#setStatus(instance.id, "error", null, `Workspace unavailable: ${instance.workspace}`);
      return;
    }
    const instanceDir = path.join(this.stateDir, "instances", instance.id);
    await mkdir(instanceDir, { recursive: true });
    const env = this.#instanceEnvironment(instance, instanceDir);
    await this.#setStatus(instance.id, "starting", null, null);
    let child;
    try {
      child = this.spawnImpl(this.nodeBinary, [plugin.resolvedEntry], {
        cwd: ROOT,
        env: { ...process.env, ...env },
        stdio: ["ignore", "inherit", "inherit"],
      });
    } catch (error) {
      await this.#setStatus(instance.id, "error", null, error.message);
      return;
    }
    const record = {
      child,
      instance,
      fingerprint: assignmentFingerprint(instance),
      expectedStop: false,
      startedAt: Date.now(),
    };
    this.processes.set(instance.id, record);
    child.once("error", (error) => {
      this.processes.delete(instance.id);
      this.#scheduleRestart(instance.id);
      this.#setStatus(instance.id, "error", null, error.message).catch(() => undefined);
    });
    child.once("exit", (code, signal) => {
      const current = this.processes.get(instance.id);
      this.processes.delete(instance.id);
      const expected = current?.expectedStop || this.stopping || instance.desired_state === "stopped";
      const runtimeState = expected ? "stopped" : "error";
      const error = expected ? null : `Plugin exited (${signal || code || "unknown"})`;
      if (!expected) this.#scheduleRestart(instance.id);
      this.#setStatus(instance.id, runtimeState, null, error).catch(() => undefined);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (child.exitCode === null && this.processes.has(instance.id)) {
      this.restartState.delete(instance.id);
      await this.#setStatus(instance.id, "running", null, null);
    }
  }

  async stopInstance(instanceId, graceMs = 5_000) {
    const record = this.processes.get(instanceId);
    if (!record) {
      await this.#setStatus(instanceId, "stopped", null, null);
      return;
    }
    record.expectedStop = true;
    await this.#setStatus(instanceId, "stopping", this.statuses.get(instanceId)?.adapter_id || null, null);
    if (record.child.exitCode === null) record.child.kill("SIGTERM");
    const exited = new Promise((resolve) => record.child.once("exit", resolve));
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), graceMs)),
    ]);
    if (timedOut && record.child.exitCode === null) record.child.kill("SIGKILL");
    this.processes.delete(instanceId);
    await this.#setStatus(instanceId, "stopped", null, null);
  }

  #instanceEnvironment(instance, instanceDir) {
    const config = instance.config && typeof instance.config === "object" ? instance.config : {};
    const common = {
      AGENT_MSG_CENTER_URL: this.centerUrl,
      AGENT_MSG_CENTER_API_KEY: this.apiKey,
      AGENT_INSTANCE_ID: instance.id,
      WORKSPACE: instance.workspace,
      AGENT_SESSION_DISCOVERY_POLICY: instance.discovery_policy,
    };
    if (instance.platform === "opencode") {
      return compactEnv({
        ...common,
        OPENCODE_WORKSPACE: instance.workspace,
        OPENCODE_ADAPTER_STATE: path.join(instanceDir, "adapter-state.json"),
        OPENCODE_DISCOVERY_POLICY: instance.discovery_policy,
        OPENCODE_URL: instance.mode === "attach" ? config.url : null,
        OPENCODE_HOSTNAME: config.hostname,
        OPENCODE_PORT: config.port,
        OPENCODE_USERNAME: config.username,
        OPENCODE_PASSWORD: config.password,
        OPENCODE_SESSION_ALLOWLIST: arrayValue(config.session_allowlist),
      });
    }
    if (instance.platform === "codex") {
      return compactEnv({
        ...common,
        CODEX_WORKSPACE: instance.workspace,
        CODEX_ADAPTER_STATE: path.join(instanceDir, "adapter-state.json"),
        CODEX_NATIVE_INSTANCE_ID: `codex:${this.stateStore.snapshot().nativeRunnerId}:${instance.id}`,
        CODEX_DISCOVERY_POLICY: instance.discovery_policy,
        CODEX_BIN: config.binary,
        CODEX_SANDBOX: config.sandbox,
        CODEX_APPROVAL_POLICY: config.approval_policy,
        CODEX_THREAD_ALLOWLIST: arrayValue(config.session_allowlist),
      });
    }
    return compactEnv({
      ...common,
      CLAUDE_WORKSPACE: instance.workspace,
      CLAUDE_ADAPTER_STATE: path.join(instanceDir, "adapter-state.json"),
      CLAUDE_NATIVE_INSTANCE_ID: `claude-code:${this.stateStore.snapshot().nativeRunnerId}:${instance.id}`,
      CLAUDE_BIN: config.binary,
      CLAUDE_MODEL: config.model,
      CLAUDE_PERMISSION_MODE: config.permission_mode,
      CLAUDE_MAX_TURNS: config.max_turns,
      CLAUDE_SESSION_ID: config.session_id,
    });
  }

  async #setStatus(instanceId, runtimeState, adapterId, error) {
    const status = { runtime_state: runtimeState, adapter_id: adapterId, error };
    this.statuses.set(instanceId, status);
    if (!this.runnerId || !this.connectionId) return;
    await this.client.reportInstance(instanceId, {
      runner_id: this.runnerId,
      connection_id: this.connectionId,
      ...status,
    }).catch((reportError) => {
      this.logger.warn?.(`[runner] unable to report ${instanceId}: ${reportError.message}`);
    });
  }

  async #refreshAdapterIds() {
    let adapters;
    try {
      adapters = (await this.client.listAdapters()).adapters || [];
    } catch {
      return;
    }
    for (const [instanceId, status] of this.statuses) {
      const adapter = adapters.find((item) => item?.metadata?.agent_instance_id === instanceId);
      if (adapter?.id && status.adapter_id !== adapter.id) {
        this.statuses.set(instanceId, { ...status, adapter_id: adapter.id });
      }
    }
  }

  #scheduleRestart(instanceId) {
    const previous = this.restartState.get(instanceId);
    const attempts = (previous?.attempts || 0) + 1;
    const delayMs = Math.min(1_000 * 2 ** Math.min(attempts - 1, 5), 30_000);
    this.restartState.set(instanceId, { attempts, retryAt: Date.now() + delayMs });
  }
}

function compactEnv(value) {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null && item !== "")
      .map(([key, item]) => [key, String(item)]),
  );
}

function arrayValue(value) {
  return Array.isArray(value) ? value.join(",") : value;
}

function assignmentFingerprint(instance) {
  return JSON.stringify(sortObject({
    platform: instance.platform,
    mode: instance.mode,
    workspace: instance.workspace,
    discovery_policy: instance.discovery_policy,
    config: instance.config || {},
  }));
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortObject(item)]),
    );
  }
  return value;
}
