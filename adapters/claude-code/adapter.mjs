import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { MessageCenterClient } from "../../runtime/adapter-client.mjs";
import { ClaudeCodeCliRunner, ClaudeCodeCliError, claudeContentBlocks } from "./cli-runner.mjs";
import { loadClaudeCodeAdapterConfig } from "./config.mjs";
import { ClaudeStateStore } from "./state-store.mjs";

export const CLAUDE_CODE_CAPABILITIES = [
  "delivery.poll",
  "intervention.enqueue_next",
  "observe.lifecycle",
  "observe.messages",
  "observe.tools",
  "session.state.report",
];

export class ClaudeCodeMessageCenterAdapter {
  constructor({
    config = loadClaudeCodeAdapterConfig(),
    messageCenter,
    executor,
    stateStore,
    logger = console,
    now = Date.now,
  } = {}) {
    this.config = config;
    this.messageCenter = messageCenter || new MessageCenterClient({
      baseUrl: config.messageCenterUrl,
      apiKey: config.messageCenterApiKey,
    });
    this.executor = executor || new ClaudeCodeCliRunner({
      binary: config.claudeBinary,
      cwd: config.workspace,
      model: config.model,
      permissionMode: config.permissionMode,
      maxTurns: config.maxTurns,
      logger,
    });
    this.stateStore = stateStore || new ClaudeStateStore(config.statePath);
    this.logger = logger;
    this.now = now;
    this.adapterId = null;
    this.connectionId = null;
    this.sessionId = null;
    this.currentRunId = null;
    this.running = false;
    this.stopping = false;
    this.pollPromise = null;
    this.heartbeatTimer = null;
    this.abortController = null;
  }

  async initialize() {
    const state = await this.stateStore.load();
    if (!state.claudeSessionId && this.config.initialClaudeSessionId) {
      await this.stateStore.update((draft) => {
        draft.claudeSessionId = this.config.initialClaudeSessionId;
      });
    }
    this.connectionId = randomUUID();
    const registered = await this.messageCenter.registerAdapter({
      ...(state.adapterId ? { id: state.adapterId } : {}),
      name: `Claude Code (${hostname()})`,
      platform: "claude-code",
      native_instance_id:
        this.config.nativeInstanceId || `claude-code:${hostname()}:${state.profileId}`,
      adapter_contract_version: "1.0",
      native_api_version: "cli",
      capabilities: CLAUDE_CODE_CAPABILITIES,
      limits: { max_inline_bytes: this.config.maxInlineBytes, concurrent_runs_per_session: 1 },
      metadata: {
        transport: "claude-code-cli-stream-json",
        workspace: this.config.workspace,
        agent_instance_id: this.config.agentInstanceId || null,
      },
      connection_id: this.connectionId,
      lease_ttl_seconds: 45,
    });
    this.adapterId = registered.adapter.id;
    const latest = this.stateStore.snapshot();
    const sessionResult = await this.messageCenter.registerSession({
      adapter_id: this.adapterId,
      native_session_id: latest.logicalSessionId,
      name: this.config.sessionName,
      workspace: this.config.workspace,
      state: this.currentRunId ? "active" : "idle",
      current_run_id: this.currentRunId,
      capabilities: CLAUDE_CODE_CAPABILITIES.filter((item) => item !== "delivery.poll"),
      metadata: {
        control: "adapter_managed",
        claude_session_id: latest.claudeSessionId,
        model: this.config.model,
        permission_mode: this.config.permissionMode,
      },
      lease_ttl_seconds: 45,
    });
    this.sessionId = sessionResult.session.id;
    await this.stateStore.update((draft) => {
      draft.adapterId = this.adapterId;
      draft.connectionId = this.connectionId;
      draft.centerSessionId = this.sessionId;
      draft.sequence = Math.max(draft.sequence || 0, sessionResult.session.last_sequence || 0);
    });
    await this.heartbeat();
    await this.#recoverOutcomes();
    return this.snapshot();
  }

  snapshot() {
    return {
      ...this.stateStore.snapshot(),
      adapterId: this.adapterId,
      centerSessionId: this.sessionId,
      currentRunId: this.currentRunId,
    };
  }

  async start() {
    if (this.running) return this.snapshot();
    await this.initialize();
    this.running = true;
    this.stopping = false;
    this.abortController = new AbortController();
    this.heartbeatTimer = setInterval(() => {
      this.heartbeat()
        .then(() => this.#recoverOutcomes())
        .catch((error) => this.logger.warn?.(`[claude-code-adapter] heartbeat failed: ${error.message}`));
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
    this.pollPromise = this.#pollLoop(this.abortController.signal);
    return this.snapshot();
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.running = false;
    clearInterval(this.heartbeatTimer);
    this.abortController?.abort();
    this.executor.stop?.();
    await this.pollPromise?.catch(() => undefined);
    this.pollPromise = null;
    await this.stateStore.flush();
  }

  async runOnce() {
    await this.initialize();
    return this.pollOnce();
  }

  async heartbeat() {
    if (!this.adapterId || !this.sessionId) return;
    const state = this.stateStore.snapshot();
    return this.messageCenter.heartbeat(this.adapterId, {
      connection_id: this.connectionId,
      lease_ttl_seconds: 45,
      sessions: [{
        session_id: this.sessionId,
        state: this.currentRunId ? "active" : "idle",
        current_run_id: this.currentRunId,
        last_sequence: state.sequence || 0,
      }],
    });
  }

  async pollOnce() {
    if (this.currentRunId) return [];
    const items = await this.messageCenter.pollDeliveries(this.adapterId, {
      limit: 1,
      leaseSeconds: this.config.deliveryLeaseSeconds,
    });
    for (const item of items) await this.applyDelivery(item);
    return items;
  }

  async applyDelivery(item) {
    const delivery = item?.delivery || item;
    const intervention = item?.intervention;
    if (!delivery?.id || !delivery.lease_token || !intervention?.id) {
      throw new TypeError("Delivery poll item is incomplete");
    }
    if ((delivery.session_id || intervention.session_id) !== this.sessionId) {
      await this.#ack(delivery, "failed", {
        code: "SESSION_MAPPING_NOT_FOUND",
        message: "The Claude Code session mapping is unavailable",
      });
      return { status: "failed" };
    }
    const replay = this.stateStore.snapshot().deliveries[delivery.id];
    if (replay?.phase === "applied" || replay?.phase === "completed") {
      await this.#finalizeAccepted(delivery, intervention, replay);
      return { status: replay.outcomeStatus, replayed: true };
    }
    if (intervention.mode !== "enqueue_next" && intervention.fallback !== "enqueue_next") {
      await this.#ack(delivery, "failed", {
        code: "UNSUPPORTED_DELIVERY_MODE",
        message: "Claude Code CLI supports enqueue_next",
      });
      return { status: "failed" };
    }
    const text = interventionText(intervention.content);
    if (text === null) {
      await this.#ack(delivery, "failed", {
        code: "UNSUPPORTED_CONTENT",
        message: "Claude Code adapter accepts content.type=text",
      });
      return { status: "failed" };
    }
    if (Buffer.byteLength(text, "utf8") > this.config.maxInlineBytes) {
      await this.#ack(delivery, "failed", {
        code: "CONTENT_TOO_LARGE",
        message: `Text exceeds ${this.config.maxInlineBytes} UTF-8 bytes`,
      });
      return { status: "failed" };
    }

    const runId = `claude-run:${randomUUID()}`;
    const application = {
      phase: "applied",
      deliveryId: delivery.id,
      interventionId: intervention.id,
      runId,
      outcomeStatus: "scheduled_for_next_turn",
      appliedAt: "claude_cli_process",
      evidenceId: runId,
      acknowledged: false,
      outcomePublished: false,
    };
    await this.stateStore.update((draft) => {
      draft.deliveries[delivery.id] = application;
    });
    this.currentRunId = runId;
    await this.#publishObservation("user.message.created", {
      text,
      source: intervention.source || "message-center",
    }, { runId, interventionId: intervention.id, causationId: intervention.id });
    await this.#publishObservation("run.started", {
      native_runtime: "claude-code-cli",
    }, { runId, interventionId: intervention.id, causationId: intervention.id });
    await this.#finalizeAccepted(delivery, intervention, application);

    const resumeSessionId = this.stateStore.snapshot().claudeSessionId;
    try {
      const execution = await this.executor.run({
        prompt: text,
        resumeSessionId,
        signal: this.abortController?.signal,
        onEvent: (event) => this.#handleNativeEvent(event, {
          runId,
          interventionId: intervention.id,
        }),
      });
      if (execution.sessionId) await this.#rememberClaudeSession(execution.sessionId);
      if (!execution.result) {
        await this.#publishObservation("run.completed", {
          exit_code: execution.exitCode,
        }, { runId, interventionId: intervention.id, causationId: intervention.id });
      }
      await this.stateStore.update((draft) => {
        if (draft.deliveries[delivery.id]) draft.deliveries[delivery.id].phase = "completed";
      });
      return { status: application.outcomeStatus, runId };
    } catch (error) {
      const detail = error instanceof ClaudeCodeCliError
        ? { code: "CLAUDE_CODE_CLI_FAILED", message: error.message, exit_code: error.exitCode }
        : { code: "CLAUDE_CODE_ERROR", message: String(error?.message || error) };
      await this.#publishObservation("run.failed", detail, {
        runId,
        interventionId: intervention.id,
        causationId: intervention.id,
      }).catch((publishError) => {
        this.logger.warn?.(`[claude-code-adapter] unable to publish run failure: ${publishError.message}`);
      });
      await this.stateStore.update((draft) => {
        if (draft.deliveries[delivery.id]) {
          draft.deliveries[delivery.id].phase = "completed";
          draft.deliveries[delivery.id].executionError = detail;
        }
      });
      return { status: application.outcomeStatus, runId, executionError: detail };
    } finally {
      this.currentRunId = null;
      await this.heartbeat().catch(() => undefined);
    }
  }

  async #handleNativeEvent(event, context) {
    if (typeof event?.session_id === "string" && event.session_id) {
      await this.#rememberClaudeSession(event.session_id);
    }
    if (event?.type === "assistant") {
      for (const block of claudeContentBlocks(event)) {
        if (block?.type === "text" && typeof block.text === "string" && block.text) {
          await this.#publishObservation("assistant.message.completed", {
            message_id: event.message?.id || null,
            text: truncateText(block.text, this.config.maxInlineBytes),
          }, { ...context, causationId: context.interventionId });
        } else if (block?.type === "tool_use") {
          await this.#publishObservation("tool.call.started", {
            tool_call_id: block.id || null,
            tool: block.name || null,
            input: jsonSafe(block.input),
          }, { ...context, causationId: context.interventionId });
        }
      }
      return;
    }
    if (event?.type === "user") {
      for (const block of claudeContentBlocks(event)) {
        if (block?.type !== "tool_result") continue;
        const failed = block.is_error === true;
        await this.#publishObservation(failed ? "tool.call.failed" : "tool.call.completed", {
          tool_call_id: block.tool_use_id || null,
          content: truncateJson(block.content, this.config.maxInlineBytes),
        }, { ...context, causationId: context.interventionId });
      }
      return;
    }
    if (event?.type === "result") {
      const failed = event.is_error === true || event.subtype === "error";
      await this.#publishObservation(failed ? "run.failed" : "run.completed", {
        subtype: event.subtype || null,
        duration_ms: numberOrNull(event.duration_ms),
        duration_api_ms: numberOrNull(event.duration_api_ms),
        num_turns: numberOrNull(event.num_turns),
        total_cost_usd: numberOrNull(event.total_cost_usd),
        ...(failed ? { error: truncateText(String(event.result || "Claude Code reported an error"), 8_192) } : {}),
      }, { ...context, causationId: context.interventionId });
    }
  }

  async #publishObservation(type, payload, {
    runId = null,
    interventionId = null,
    causationId = null,
  } = {}) {
    let sequence;
    await this.stateStore.update((draft) => {
      draft.sequence = (draft.sequence || 0) + 1;
      sequence = draft.sequence;
    });
    return this.messageCenter.publishObservation({
      idempotency_key: `claude-code:${this.sessionId}:${sequence}`,
      adapter_id: this.adapterId,
      session_id: this.sessionId,
      run_id: runId,
      sequence,
      type,
      payload: jsonSafe(payload),
      causation_id: causationId,
      intervention_id: interventionId,
      transient: false,
      occurred_at: new Date(this.now()).toISOString(),
    });
  }

  async #rememberClaudeSession(sessionId) {
    if (!sessionId || this.stateStore.snapshot().claudeSessionId === sessionId) return;
    await this.stateStore.update((draft) => {
      draft.claudeSessionId = sessionId;
    });
  }

  async #finalizeAccepted(delivery, intervention, application) {
    if (!application.acknowledged) {
      await this.#ack(delivery, "accepted", null, application.runId);
      application.acknowledged = true;
      await this.stateStore.update((draft) => {
        if (draft.deliveries[delivery.id]) draft.deliveries[delivery.id].acknowledged = true;
      });
    }
    if (!application.outcomePublished) {
      await this.messageCenter.publishOutcome({
        idempotency_key: `claude-code:${delivery.id}:scheduled`,
        intervention_id: intervention.id,
        delivery_id: delivery.id,
        adapter_id: this.adapterId,
        session_id: this.sessionId,
        run_id: application.runId,
        status: application.outcomeStatus,
        applied_at: application.appliedAt,
        evidence_id: application.evidenceId,
        detail: { native_runtime: "claude-code-cli" },
        occurred_at: new Date(this.now()).toISOString(),
      });
      application.outcomePublished = true;
      await this.stateStore.update((draft) => {
        if (draft.deliveries[delivery.id]) draft.deliveries[delivery.id].outcomePublished = true;
      });
    }
  }

  async #recoverOutcomes() {
    for (const record of Object.values(this.stateStore.snapshot().deliveries || {})) {
      if (!record.acknowledged || record.outcomePublished) continue;
      try {
        await this.messageCenter.publishOutcome({
          idempotency_key: `claude-code:${record.deliveryId}:scheduled`,
          intervention_id: record.interventionId,
          delivery_id: record.deliveryId,
          adapter_id: this.adapterId,
          session_id: this.sessionId,
          run_id: record.runId,
          status: record.outcomeStatus,
          applied_at: record.appliedAt,
          evidence_id: record.evidenceId,
          detail: { native_runtime: "claude-code-cli" },
          occurred_at: new Date(this.now()).toISOString(),
        });
        await this.stateStore.update((draft) => {
          if (draft.deliveries[record.deliveryId]) {
            draft.deliveries[record.deliveryId].outcomePublished = true;
          }
        });
      } catch (error) {
        this.logger.warn?.(`[claude-code-adapter] outcome recovery failed: ${error.message}`);
      }
    }
  }

  #ack(delivery, status, error = null, runId = null) {
    return this.messageCenter.acknowledgeDelivery(delivery.id, {
      lease_token: delivery.lease_token,
      status,
      ...(runId ? { run_id: runId } : {}),
      ...(status === "retry" ? { retry_after_ms: this.config.busyRetryMs } : {}),
      ...(error ? { error } : {}),
    });
  }

  async #pollLoop(signal) {
    while (!signal.aborted) {
      try {
        await this.pollOnce();
      } catch (error) {
        this.logger.warn?.(`[claude-code-adapter] delivery poll failed: ${error.message}`);
      }
      await abortableDelay(this.config.deliveryPollIntervalMs, signal);
    }
  }
}

export function interventionText(content) {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  return null;
}

function truncateText(value, maxBytes) {
  const text = String(value || "");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return `${Buffer.from(text).subarray(0, Math.max(0, maxBytes - 32)).toString("utf8")}…[truncated]`;
}

function truncateJson(value, maxBytes) {
  const serialized = JSON.stringify(jsonSafe(value));
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) return jsonSafe(value);
  return { truncated: true, preview: truncateText(serialized, Math.min(maxBytes, 16_384)) };
}

function jsonSafe(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function abortableDelay(milliseconds, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
