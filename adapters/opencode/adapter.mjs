import { createOpenCodeId, OpenCodeHttpError } from "./opencode-client.mjs";

const CAPABILITIES = [
  "delivery.poll",
  "intervention.enqueue_next",
  "observe.lifecycle",
  "observe.messages",
  "observe.tools",
];

export class OpenCodeAdapter {
  constructor({
    messageCenter,
    opencode,
    ledger,
    config,
    processManager = null,
    logger = console,
  }) {
    this.messageCenter = messageCenter;
    this.opencode = opencode;
    this.ledger = ledger;
    this.config = config;
    this.processManager = processManager;
    this.logger = logger;
    this.health = null;
    this.controller = null;
    this.tasks = [];
    this.observationFlush = Promise.resolve();
  }

  async initialize() {
    await this.ledger.load();
    this.health = await this.opencode.health();
    if (this.health?.healthy !== true) throw new Error("OpenCode health check did not report healthy=true");
    await this.#registerAdapter();
    await this.reconcile();
    await this.flushObservationOutbox();
    await this.flushPendingOutcomes();
    await this.heartbeat();
    return this.snapshot();
  }

  async start() {
    if (this.controller) return this.snapshot();
    await this.initialize();
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.tasks = [
      this.#eventLoop(signal),
      this.#periodic("heartbeat", () => this.heartbeat(), this.config.heartbeatIntervalMs, signal),
      this.#periodic("reconcile", () => this.reconcile(), this.config.reconcileIntervalMs, signal),
      this.#periodic("delivery", () => this.pollDeliveriesOnce(), this.config.deliveryPollIntervalMs, signal),
    ];
    return this.snapshot();
  }

  async stop() {
    this.controller?.abort();
    this.controller = null;
    await Promise.allSettled(this.tasks);
    this.tasks = [];
    await this.ledger.flush();
    await this.processManager?.stop();
  }

  snapshot() {
    return this.ledger.snapshot();
  }

  async reconcile() {
    const discoveryPolicy = this.config.discoveryPolicy ||
      (this.config.mode === "managed" ? "managed_only" : "workspace");
    const allowlist = new Set(this.config.sessionAllowlist || []);
    const registered = this.ledger.snapshot().sessions || {};
    const directories = new Set([this.config.workspace]);
    if (discoveryPolicy === "all" || discoveryPolicy === "allowlist") {
      try {
        const projects = toArray(await this.opencode.projects(), "projects");
        for (const project of projects) {
          if (project?.worktree) directories.add(project.worktree);
        }
      } catch (error) {
        this.logger.warn?.(`[opencode-adapter] project discovery failed: ${error.message}`);
      }
    }

    const seen = new Set();
    let managedSessionFound = false;
    let workspaceChecked = false;
    for (const directory of directories) {
      let sessions;
      let statuses;
      try {
        [sessions, statuses] = await Promise.all([
          this.opencode.sessions(directory),
          this.opencode.sessionStatuses(directory),
        ]);
      } catch (error) {
        this.logger.warn?.(
          `[opencode-adapter] session reconciliation failed for ${directory}: ${error.message}`,
        );
        continue;
      }
      if (directory === this.config.workspace) workspaceChecked = true;
      const statusMap = statuses && typeof statuses === "object" ? statuses : {};
      for (const nativeSession of toArray(sessions, "sessions")) {
        if (!nativeSession?.id || seen.has(nativeSession.id)) continue;
        seen.add(nativeSession.id);
        const effectiveDirectory = nativeSession.directory || directory;
        const knownManaged = registered[nativeSession.id]?.managed === true;
        if (knownManaged) managedSessionFound = true;
        if (!shouldDiscoverOpenCodeSession({
          policy: discoveryPolicy,
          nativeSessionId: nativeSession.id,
          directory: effectiveDirectory,
          workspace: this.config.workspace,
          allowlist,
          knownManaged,
        })) continue;
        await this.registerNativeSession(
          nativeSession,
          statusMap[nativeSession.id],
          effectiveDirectory,
          { managed: knownManaged },
        );
      }
    }
    if (this.config.mode === "managed" && workspaceChecked && !managedSessionFound) {
      const nativeSession = await this.opencode.createSession(this.config.workspace, {
        title: "Agent Message Center",
      });
      if (!nativeSession?.id) throw new Error("OpenCode did not return a session from POST /session");
      await this.registerNativeSession(nativeSession, "idle", this.config.workspace, { managed: true });
    }
    await this.flushObservationOutbox();
    await this.flushPendingOutcomes();
    return this.snapshot();
  }

  async registerNativeSession(nativeSession, nativeStatus, fallbackDirectory, { managed = false } = {}) {
    const state = normalizeSessionState(nativeStatus);
    const directory = nativeSession.directory || fallbackDirectory || this.config.workspace;
    const current = this.ledger.snapshot().sessions[nativeSession.id];
    const result = await this.messageCenter.registerSession({
      adapter_id: this.#adapterId(),
      native_session_id: nativeSession.id,
      name: nativeSession.title || nativeSession.id,
      workspace: directory,
      state,
      current_run_id: state === "idle" ? null : current?.currentRunId ?? null,
      capabilities: CAPABILITIES.filter((capability) => capability !== "delivery.poll"),
      metadata: {
        project_id: nativeSession.projectID ?? null,
        opencode_session_version: nativeSession.version ?? null,
        control: managed || current?.managed === true ? "adapter_managed" : "discovery_only",
      },
      lease_ttl_seconds: 45,
    });
    const centerSession = result.session;
    await this.ledger.update((ledger) => {
      const previous = ledger.sessions[nativeSession.id] ?? {};
      ledger.sessions[nativeSession.id] = {
        ...previous,
        nativeSessionId: nativeSession.id,
        centerSessionId: centerSession.id,
        name: nativeSession.title || previous.name || nativeSession.id,
        directory,
        projectId: nativeSession.projectID ?? previous.projectId ?? null,
        managed: managed || previous.managed === true,
        state,
        currentRunId: state === "idle" ? null : previous.currentRunId ?? null,
        lastSequence: Math.max(previous.lastSequence ?? 0, centerSession.last_sequence ?? 0),
        messageRoles: previous.messageRoles ?? {},
        seenEvents: previous.seenEvents ?? {},
      };
    });
    return centerSession;
  }

  async heartbeat() {
    const state = this.ledger.snapshot();
    const sessions = Object.values(state.sessions)
      .filter((session) => session.centerSessionId)
      .map((session) => ({
        session_id: session.centerSessionId,
        state: session.state || "idle",
        current_run_id: session.currentRunId ?? null,
        last_sequence: session.lastSequence ?? 0,
      }));
    return this.messageCenter.heartbeat(this.#adapterId(), {
      connection_id: state.connectionId,
      lease_ttl_seconds: 45,
      sessions,
    });
  }

  async pollDeliveriesOnce() {
    const items = await this.messageCenter.pollDeliveries(this.#adapterId(), {
      limit: 10,
      leaseSeconds: this.config.deliveryLeaseSeconds,
    });
    for (const item of items) {
      try {
        await this.applyDelivery(item);
      } catch (error) {
        this.logger.error?.(
          `[opencode-adapter] delivery ${item?.delivery?.id ?? "unknown"} failed: ${error.message}`,
        );
      }
    }
    return items.length;
  }

  async applyDelivery(item) {
    const delivery = item?.delivery ?? item;
    const intervention = item?.intervention;
    if (!delivery?.id || !delivery.lease_token || !intervention) {
      throw new TypeError("Delivery poll item is incomplete");
    }
    const session = this.#sessionByCenterId(delivery.session_id || intervention.session_id);
    if (!session) {
      await this.#ack(delivery, "failed", {
        code: "SESSION_MAPPING_NOT_FOUND",
        message: "The OpenCode session mapping is unavailable",
      });
      return;
    }
    const canEnqueue =
      intervention.mode === "enqueue_next" ||
      (intervention.mode === "steer_current" && intervention.fallback === "enqueue_next");
    if (!canEnqueue) {
      await this.#ack(delivery, "failed", {
        code: "UNSUPPORTED_DELIVERY_MODE",
        message: `OpenCode adapter cannot apply ${intervention.mode}`,
      });
      return;
    }
    const text = interventionText(intervention.content);
    if (text === null) {
      await this.#ack(delivery, "failed", {
        code: "UNSUPPORTED_CONTENT",
        message: "OpenCode adapter currently accepts text interventions",
      });
      return;
    }

    let record = this.ledger.snapshot().deliveries[delivery.id];
    let submitted = record?.state === "submitted" || record?.state === "acknowledged";
    if (!submitted && record) {
      try {
        await this.opencode.sessionMessage(
          session.nativeSessionId,
          record.nativeMessageId,
          session.directory,
        );
        submitted = true;
      } catch (error) {
        if (!(error instanceof OpenCodeHttpError) || error.status !== 404) {
          await this.#ack(delivery, "retry", nativeError(error), this.config.busyRetryMs);
          return;
        }
      }
    }

    if (!submitted) {
      let nativeState;
      try {
        const statuses = await this.opencode.sessionStatuses(session.directory);
        nativeState = normalizeSessionState(statuses?.[session.nativeSessionId]);
        await this.#setSessionState(
          session.nativeSessionId,
          nativeState,
          nativeState === "idle" ? null : session.currentRunId,
        );
      } catch (error) {
        await this.#ack(delivery, "retry", nativeError(error), this.config.busyRetryMs);
        return;
      }
      if (nativeState !== "idle") {
        await this.#ack(delivery, "retry", null, this.config.busyRetryMs);
        return;
      }
      if (!record) {
        record = {
          deliveryId: delivery.id,
          interventionId: intervention.id,
          centerSessionId: session.centerSessionId,
          nativeSessionId: session.nativeSessionId,
          nativeMessageId: createOpenCodeId("msg"),
          state: "prepared",
          acknowledged: false,
          outcomeReported: false,
        };
        await this.ledger.update((ledger) => {
          ledger.deliveries[delivery.id] = record;
        });
      }
      try {
        await this.opencode.promptAsync({
          sessionId: session.nativeSessionId,
          directory: session.directory,
          messageId: record.nativeMessageId,
          text,
        });
        submitted = true;
      } catch (error) {
        const retryable = !(error instanceof OpenCodeHttpError) || error.status === 0 || error.status >= 500;
        await this.#ack(
          delivery,
          retryable ? "retry" : "failed",
          nativeError(error),
          this.config.busyRetryMs,
        );
        return;
      }
    }

    await this.ledger.update((ledger) => {
      const saved = ledger.deliveries[delivery.id];
      saved.state = "submitted";
      saved.leaseToken = delivery.lease_token;
      saved.updatedAt = new Date().toISOString();
    });
    await this.#ack(delivery, "accepted", null, 0, record.nativeMessageId);
    await this.ledger.update((ledger) => {
      const saved = ledger.deliveries[delivery.id];
      saved.state = "acknowledged";
      saved.acknowledged = true;
      saved.updatedAt = new Date().toISOString();
    });
    await this.#publishDeliveryOutcome(delivery.id);
  }

  async handleGlobalEvent(envelope) {
    const event = envelope?.payload ?? envelope?.event ?? envelope;
    if (!event?.type) return;
    const properties = event.properties ?? {};
    const info = properties.info;
    const directory = envelope?.directory || info?.directory || this.config.workspace;

    if ((event.type === "session.created" || event.type === "session.updated") && info?.id) {
      const existing = this.ledger.snapshot().sessions[info.id];
      await this.registerNativeSession(info, existing?.state || "idle", directory);
      return;
    }
    if (event.type === "session.deleted" && info?.id) {
      await this.#setSessionState(info.id, "closed", null);
      return;
    }

    const nativeSessionId = eventSessionId(event);
    if (!nativeSessionId) return;
    let session = this.ledger.snapshot().sessions[nativeSessionId];
    if (!session) {
      const minimal = { id: nativeSessionId, title: nativeSessionId, directory };
      await this.registerNativeSession(minimal, "idle", directory);
      session = this.ledger.snapshot().sessions[nativeSessionId];
    }

    switch (event.type) {
      case "session.status":
        await this.#applyNativeStatus(nativeSessionId, properties.status);
        break;
      case "session.idle":
        await this.#applyNativeStatus(nativeSessionId, { type: "idle" });
        break;
      case "session.error":
        await this.#handleSessionError(nativeSessionId, properties.error);
        break;
      case "message.updated":
        await this.#handleMessageUpdated(nativeSessionId, info);
        break;
      case "message.part.updated":
        await this.#handlePartUpdated(nativeSessionId, properties.part, properties.delta);
        break;
      case "permission.updated":
      case "permission.asked":
        await this.#emitObservation(nativeSessionId, "permission.requested", properties, {
          nativeKey: `permission:${properties.id || properties.permissionID}:requested`,
        });
        break;
      case "permission.replied":
        await this.#emitObservation(nativeSessionId, "permission.resolved", properties, {
          nativeKey: `permission:${properties.permissionID}:replied:${properties.response}`,
        });
        break;
      default:
        break;
    }
  }

  async flushObservationOutbox() {
    const operation = this.observationFlush.then(async () => {
      for (;;) {
        const next = this.ledger.snapshot().observationOutbox[0];
        if (!next) break;
        try {
          await this.messageCenter.publishObservation(next);
        } catch (error) {
          this.logger.warn?.(`[opencode-adapter] observation upload deferred: ${error.message}`);
          break;
        }
        await this.ledger.update((ledger) => {
          if (ledger.observationOutbox[0]?.idempotency_key === next.idempotency_key) {
            ledger.observationOutbox.shift();
          } else {
            ledger.observationOutbox = ledger.observationOutbox.filter(
              (item) => item.idempotency_key !== next.idempotency_key,
            );
          }
        });
      }
    });
    this.observationFlush = operation.catch(() => undefined);
    return operation;
  }

  async flushPendingOutcomes() {
    const snapshot = this.ledger.snapshot();
    for (const [deliveryId, record] of Object.entries(snapshot.deliveries)) {
      if (record.acknowledged && !record.outcomeReported) {
        try {
          await this.#publishDeliveryOutcome(deliveryId);
        } catch (error) {
          this.logger.warn?.(`[opencode-adapter] outcome upload deferred: ${error.message}`);
        }
      }
    }
  }

  async #registerAdapter() {
    const snapshot = this.ledger.snapshot();
    const result = await this.messageCenter.registerAdapter({
      name: "Local OpenCode",
      platform: "opencode",
      native_instance_id: `opencode:${snapshot.profileId}`,
      adapter_contract_version: "1.0",
      native_api_version: this.health?.version ? String(this.health.version) : "unknown",
      capabilities: CAPABILITIES,
      limits: { max_inline_bytes: 65_536, concurrent_runs_per_session: 1 },
      metadata: {
        mode: this.config.mode,
        base_url: this.opencode.baseUrl,
        workspace: this.config.workspace,
        discovery_policy: this.config.discoveryPolicy ||
          (this.config.mode === "managed" ? "managed_only" : "workspace"),
        agent_instance_id: this.config.agentInstanceId || null,
      },
      lease_ttl_seconds: 45,
    });
    await this.ledger.update((ledger) => {
      ledger.adapterId = result.adapter.id;
      ledger.connectionId = result.adapter.connection_id;
    });
  }

  async #applyNativeStatus(nativeSessionId, nativeStatus) {
    const state = normalizeSessionState(nativeStatus);
    const session = this.ledger.snapshot().sessions[nativeSessionId];
    if (!session || session.state === state) return;
    if (state === "active") {
      const runId = session.currentRunId || createOpenCodeId("evt");
      await this.#setSessionState(nativeSessionId, "active", runId);
      await this.#emitObservation(nativeSessionId, "run.started", { native_status: nativeStatus }, {
        runId,
        nativeKey: `run:${runId}:started`,
      });
      return;
    }
    if (state === "idle") {
      const runId = session.currentRunId;
      if (runId) {
        await this.#emitObservation(nativeSessionId, "run.completed", { status: "completed" }, {
          runId,
          nativeKey: `run:${runId}:completed`,
        });
      }
      await this.#setSessionState(nativeSessionId, "idle", null);
      return;
    }
    await this.#setSessionState(nativeSessionId, state, session.currentRunId);
    await this.#emitObservation(nativeSessionId, "session.state.changed", { state }, {
      runId: session.currentRunId,
      nativeKey: `session-state:${state}:${session.currentRunId || "none"}`,
    });
  }

  async #handleSessionError(nativeSessionId, error) {
    const session = this.ledger.snapshot().sessions[nativeSessionId];
    await this.#emitObservation(nativeSessionId, "run.failed", { error: error ?? null }, {
      runId: session?.currentRunId ?? null,
      nativeKey: `run:${session?.currentRunId || "unknown"}:failed:${error?.name || "error"}`,
    });
    await this.#setSessionState(nativeSessionId, "error", null);
    await this.#emitObservation(nativeSessionId, "session.state.changed", { state: "error" }, {
      nativeKey: `session-state:error:${Date.now()}`,
    });
  }

  async #handleMessageUpdated(nativeSessionId, info) {
    if (!info?.id) return;
    await this.ledger.update((ledger) => {
      const session = ledger.sessions[nativeSessionId];
      session.messageRoles[info.id] = info.role;
      const entries = Object.keys(session.messageRoles);
      if (entries.length > 500) delete session.messageRoles[entries[0]];
      if (info.role === "user" && session.state !== "active") session.currentRunId = info.id;
    });
    const linkage = this.#interventionForMessage(info.id);
    if (info.role === "user") {
      await this.#emitObservation(nativeSessionId, "user.message.created", { info }, {
        runId: info.id,
        nativeKey: `message:${info.id}:user-created`,
        ...linkage,
      });
      return;
    }
    if (info.role !== "assistant" || (!info.time?.completed && !info.finish && !info.error)) return;
    let message = { info, parts: [] };
    const session = this.ledger.snapshot().sessions[nativeSessionId];
    try {
      message = await this.opencode.sessionMessage(
        nativeSessionId,
        info.id,
        session.directory,
      );
    } catch {
      // The terminal event still contains enough evidence to record completion.
    }
    await this.#emitObservation(nativeSessionId, "assistant.message.completed", message, {
      runId: info.parentID || session.currentRunId,
      nativeKey: `message:${info.id}:assistant-completed`,
      ...this.#interventionForRun(nativeSessionId, info.parentID || session.currentRunId),
    });
  }

  async #handlePartUpdated(nativeSessionId, part, delta) {
    if (!part?.id) return;
    const session = this.ledger.snapshot().sessions[nativeSessionId];
    const role = session?.messageRoles?.[part.messageID];
    const runId = role === "user" ? part.messageID : session?.currentRunId ?? null;
    const linkage = this.#interventionForRun(nativeSessionId, runId);
    if (part.type === "text" && role === "assistant" && typeof delta === "string" && delta) {
      await this.#emitObservation(
        nativeSessionId,
        "assistant.message.delta",
        { message_id: part.messageID, part_id: part.id, delta },
        { runId, transient: true, ...linkage },
      );
      return;
    }
    if (part.type !== "tool" || !part.state?.status) return;
    const status = part.state.status;
    const type =
      status === "running"
        ? "tool.call.started"
        : status === "completed"
          ? "tool.call.completed"
          : status === "error"
            ? "tool.call.failed"
            : null;
    if (!type) return;
    await this.#emitObservation(nativeSessionId, type, part, {
      runId,
      nativeKey: `tool:${part.id}:${status}`,
      ...linkage,
    });
  }

  async #emitObservation(
    nativeSessionId,
    type,
    payload,
    {
      runId = null,
      nativeKey = null,
      transient = false,
      interventionId = null,
      causationId = null,
    } = {},
  ) {
    let observation = null;
    await this.ledger.update((ledger) => {
      const session = ledger.sessions[nativeSessionId];
      if (!session?.centerSessionId) return;
      if (nativeKey && session.seenEvents[nativeKey]) return;
      if (nativeKey) {
        session.seenEvents[nativeKey] = Date.now();
        const keys = Object.keys(session.seenEvents);
        if (keys.length > 1_000) {
          for (const key of keys.slice(0, keys.length - 800)) delete session.seenEvents[key];
        }
      }
      session.lastSequence = (session.lastSequence ?? 0) + 1;
      observation = {
        idempotency_key: `opencode:${session.centerSessionId}:${session.lastSequence}`,
        adapter_id: ledger.adapterId,
        session_id: session.centerSessionId,
        run_id: runId,
        sequence: session.lastSequence,
        type,
        payload: jsonSafe(payload),
        causation_id: causationId,
        intervention_id: interventionId,
        transient,
        occurred_at: new Date().toISOString(),
      };
      ledger.observationOutbox.push(observation);
    });
    if (observation) await this.flushObservationOutbox();
    return observation;
  }

  async #setSessionState(nativeSessionId, state, currentRunId) {
    await this.ledger.update((ledger) => {
      const session = ledger.sessions[nativeSessionId];
      if (!session) return;
      session.state = state;
      session.currentRunId = currentRunId;
    });
  }

  async #publishDeliveryOutcome(deliveryId) {
    const snapshot = this.ledger.snapshot();
    const record = snapshot.deliveries[deliveryId];
    if (!record || record.outcomeReported || !record.acknowledged) return;
    await this.messageCenter.publishOutcome({
      idempotency_key: `opencode:${deliveryId}:scheduled`,
      intervention_id: record.interventionId,
      delivery_id: deliveryId,
      adapter_id: snapshot.adapterId,
      session_id: record.centerSessionId,
      run_id: record.nativeMessageId,
      status: "scheduled_for_next_turn",
      applied_at: "native_prompt_async",
      evidence_id: record.nativeMessageId,
      detail: { native_session_id: record.nativeSessionId },
      occurred_at: new Date().toISOString(),
    });
    await this.ledger.update((ledger) => {
      ledger.deliveries[deliveryId].outcomeReported = true;
    });
  }

  #interventionForMessage(messageId) {
    const snapshot = this.ledger.snapshot();
    const record = Object.values(snapshot.deliveries).find(
      (delivery) => delivery.nativeMessageId === messageId,
    );
    return record
      ? { interventionId: record.interventionId, causationId: record.interventionId }
      : {};
  }

  #interventionForRun(nativeSessionId, runId) {
    if (!runId) return {};
    const snapshot = this.ledger.snapshot();
    const record = Object.values(snapshot.deliveries).find(
      (delivery) =>
        delivery.nativeSessionId === nativeSessionId && delivery.nativeMessageId === runId,
    );
    return record
      ? { interventionId: record.interventionId, causationId: record.interventionId }
      : {};
  }

  #sessionByCenterId(centerSessionId) {
    return Object.values(this.ledger.snapshot().sessions).find(
      (session) => session.centerSessionId === centerSessionId,
    );
  }

  #adapterId() {
    const adapterId = this.ledger.snapshot().adapterId;
    if (!adapterId) throw new Error("OpenCode adapter is not registered");
    return adapterId;
  }

  #ack(delivery, status, error = null, retryAfterMs = 0, runId = null) {
    return this.messageCenter.acknowledgeDelivery(delivery.id, {
      lease_token: delivery.lease_token,
      status,
      ...(runId ? { run_id: runId } : {}),
      ...(status === "retry" ? { retry_after_ms: retryAfterMs } : {}),
      ...(error ? { error } : {}),
    });
  }

  async #eventLoop(signal) {
    let delayMs = 250;
    while (!signal.aborted) {
      try {
        await this.opencode.subscribeGlobalEvents({
          signal,
          onEvent: (event) => this.handleGlobalEvent(event),
        });
        delayMs = 250;
      } catch (error) {
        if (signal.aborted) return;
        this.logger.warn?.(`[opencode-adapter] event stream disconnected: ${error.message}`);
      }
      await abortableDelay(delayMs, signal);
      delayMs = Math.min(delayMs * 2, 10_000);
      if (!signal.aborted) await this.reconcile().catch(() => undefined);
    }
  }

  async #periodic(name, operation, intervalMs, signal) {
    while (!signal.aborted) {
      await abortableDelay(intervalMs, signal);
      if (signal.aborted) return;
      try {
        await operation();
      } catch (error) {
        this.logger.warn?.(`[opencode-adapter] ${name} failed: ${error.message}`);
      }
    }
  }
}

export function normalizeSessionState(status) {
  const value = typeof status === "string" ? status : status?.type;
  if (value === "busy" || value === "active") return "active";
  if (value === "retry" || value === "waiting") return "waiting";
  if (value === "error") return "error";
  if (value === "closed") return "closed";
  return "idle";
}

export function interventionText(content) {
  if (typeof content === "string") return content;
  if (content && typeof content === "object" && content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  return null;
}

export function eventSessionId(event) {
  const properties = event?.properties ?? {};
  return (
    properties.sessionID ||
    properties.sessionId ||
    properties.info?.sessionID ||
    properties.info?.id ||
    properties.part?.sessionID ||
    null
  );
}

export function shouldDiscoverOpenCodeSession({
  policy,
  nativeSessionId,
  directory,
  workspace,
  allowlist = new Set(),
  knownManaged = false,
}) {
  if (knownManaged) return true;
  if (policy === "all") return true;
  if (policy === "allowlist") return allowlist.has(nativeSessionId);
  if (policy === "workspace") return directory === workspace;
  return false;
}

function toArray(value, key) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.[key])) return value[key];
  return [];
}

function interventionTextOrEmpty(value) {
  return interventionText(value) ?? "";
}

function nativeError(error) {
  return {
    code: error instanceof OpenCodeHttpError ? `OPENCODE_HTTP_${error.status || 0}` : "OPENCODE_ERROR",
    message: String(error?.message || error),
  };
}

function jsonSafe(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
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

// Kept as a named export for adapter extensions that need the same normalization.
export { interventionTextOrEmpty };
