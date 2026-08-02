import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { MessageCenterClient } from "../../runtime/adapter-client.mjs";
import { CodexAppServerClient, parseCodexNativeVersion } from "./app-server-client.mjs";
import { loadCodexAdapterConfig } from "./config.mjs";
import { CodexStateStore } from "./state-store.mjs";

export const CODEX_ADAPTER_CAPABILITIES = [
  "delivery.poll",
  "intervention.enqueue_next",
  "intervention.steer_current",
  "observe.lifecycle",
  "observe.messages",
  "observe.tools",
  "observe.reasoning_summary",
  "session.state.report",
];

const OBSERVATION_CAPABILITIES = [
  "observe.lifecycle",
  "observe.messages",
  "observe.tools",
  "observe.reasoning_summary",
  "session.state.report",
];

const CONTROL_CAPABILITIES = [
  "intervention.enqueue_next",
  "intervention.steer_current",
];

export class CodexMessageCenterAdapter {
  constructor({
    config = loadCodexAdapterConfig(),
    appServer,
    messageCenter,
    stateStore,
    logger = console,
    now = Date.now,
  } = {}) {
    this.config = config;
    this.logger = logger;
    this.now = now;
    this.messageCenter = messageCenter || new MessageCenterClient({
      baseUrl: config.messageCenterUrl,
      apiKey: config.messageCenterApiKey,
    });
    this.appServer = appServer || new CodexAppServerClient({
      binary: config.codexBinary,
      cwd: config.workspace,
      requestTimeoutMs: config.requestTimeoutMs,
      logger,
    });
    this.stateStore = stateStore || new CodexStateStore(config.statePath);
    this.allowedThreadIds = new Set(config.threadAllowlist || []);
    this.managedThreadIds = new Set();
    this.sessionsByThread = new Map();
    this.sessionsById = new Map();
    this.ownedTurns = new Map();
    this.pendingByThread = new Map();
    this.runContexts = new Map();
    this.processedEvents = new Set();
    this.sessionLocks = new Map();
    this.adapterId = null;
    this.connectionId = null;
    this.nativeApiVersion = null;
    this.nativeInstanceId = null;
    this.initialized = false;
    this.stopping = false;
    this.notificationQueue = Promise.resolve();
    this.pollPromise = null;
    this.abortController = null;
    this.heartbeatTimer = null;
    this.reconcileTimer = null;
    this.bound = false;
  }

  async initialize() {
    if (this.initialized) return;
    const state = await this.stateStore.load();
    for (const threadId of Object.keys(state.managedThreads || {})) {
      this.managedThreadIds.add(threadId);
    }
    this.#bindAppServer();
    const server = await this.appServer.start();
    this.nativeApiVersion = parseCodexNativeVersion(server);
    this.nativeInstanceId =
      this.config.nativeInstanceId ||
      `codex-app-server:${hostname()}:${server?.codexHome || "default"}`;
    await this.#registerAdapter(state);
    await this.reconcile({ ensureManagedThread: true });
    await this.heartbeat();
    await this.#recoverOutcomes();
    this.initialized = true;
  }

  async start() {
    await this.initialize();
    if (this.pollPromise) return;
    this.stopping = false;
    this.abortController = new AbortController();
    this.heartbeatTimer = setInterval(() => {
      this.heartbeat()
        .then(() => this.#recoverOutcomes())
        .catch((error) => this.#logError("heartbeat or outcome recovery failed", error));
    }, this.config.heartbeatIntervalMs);
    this.reconcileTimer = setInterval(() => {
      this.reconcile().catch((error) => this.#logError("reconcile failed", error));
    }, this.config.reconcileIntervalMs);
    this.heartbeatTimer.unref?.();
    this.reconcileTimer.unref?.();
    this.pollPromise = this.#pollLoop(this.abortController.signal);
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.reconcileTimer);
    this.heartbeatTimer = null;
    this.reconcileTimer = null;
    this.abortController?.abort();
    await this.pollPromise?.catch(() => undefined);
    this.pollPromise = null;
    await this.drainNotifications();
    await this.stateStore.flush();
    await this.appServer.stop?.();
  }

  async runOnce() {
    await this.initialize();
    return this.pollOnce();
  }

  /** Explicit runtime opt-in, useful to authorize one discovered thread safely. */
  async allowThread(threadId) {
    const normalized = String(threadId || "").trim();
    if (!normalized) throw new TypeError("threadId is required");
    this.allowedThreadIds.add(normalized);
    const record = this.sessionsByThread.get(normalized);
    if (record?.thread) {
      await this.#upsertSession(record.thread);
      return;
    }
    const thread = (await this.appServer.request("thread/read", {
      threadId: normalized,
      includeTurns: false,
    }))?.thread;
    if (thread) await this.#upsertSession(thread);
  }

  isThreadControlled(threadId) {
    return this.managedThreadIds.has(threadId) || this.allowedThreadIds.has(threadId);
  }

  async reconcile({ ensureManagedThread = false } = {}) {
    const threads = await this.#listThreads();
    const byId = new Map(threads.map((thread) => [thread.id, thread]));

    for (const threadId of this.managedThreadIds) {
      if (byId.has(threadId)) continue;
      try {
        const result = await this.appServer.request("thread/read", {
          threadId,
          includeTurns: false,
        });
        if (result?.thread) byId.set(threadId, result.thread);
      } catch (error) {
        this.logger.warn?.(`[codex-adapter] managed thread ${threadId} is unavailable: ${error.message}`);
      }
    }

    if (ensureManagedThread && ![...this.managedThreadIds].some((id) => byId.has(id))) {
      const thread = await this.#createManagedThread();
      byId.set(thread.id, thread);
    }

    const selected = [...byId.values()].filter((thread) => this.#shouldDiscoverThread(thread));
    await mapLimit(selected, 8, (thread) => this.#upsertSession(thread));
    return selected;
  }

  async heartbeat() {
    if (!this.adapterId) return;
    const sessions = [...this.sessionsByThread.values()].map((record) => ({
      session_id: record.sessionId,
      state: record.state,
      current_run_id: this.ownedTurns.get(record.threadId)?.turnId || null,
      last_sequence: record.sequence,
    }));
    const chunks = sessions.length ? chunk(sessions, 500) : [[]];
    for (const sessionChunk of chunks) {
      await this.messageCenter.heartbeat(this.adapterId, {
        connection_id: this.connectionId,
        lease_ttl_seconds: 45,
        sessions: sessionChunk,
      });
    }
  }

  async pollOnce() {
    const items = await this.messageCenter.pollDeliveries(this.adapterId, {
      limit: 10,
      leaseSeconds: this.config.deliveryLeaseSeconds,
    });
    const results = [];
    for (const item of items) {
      const delivery = item.delivery || item;
      results.push(
        await this.#withSessionLock(delivery.session_id, () => this.applyDelivery(item)),
      );
    }
    return results;
  }

  async applyDelivery(item) {
    const delivery = item.delivery || item;
    const intervention = item.intervention;
    if (!delivery?.id || !intervention?.id) {
      throw new TypeError("Delivery poll item must include delivery and intervention");
    }

    const replay = this.stateStore.snapshot().deliveries?.[delivery.id];
    if (replay?.phase === "applied" || replay?.phase === "terminal") {
      await this.#finalizeAccepted(delivery, intervention, replay);
      return { status: replay.outcomeStatus, replayed: true };
    }

    const record = this.sessionsById.get(delivery.session_id);
    if (!record) {
      return this.#retryDelivery(delivery, "SESSION_NOT_RECONCILED", "Session mapping is not loaded");
    }
    if (!this.isThreadControlled(record.threadId)) {
      await this.#failDelivery(
        delivery,
        "THREAD_NOT_AUTHORIZED",
        "Historical Codex threads are discovery-only; explicitly allowlist this thread first",
      );
      return { status: "failed", code: "THREAD_NOT_AUTHORIZED" };
    }

    const text = interventionText(intervention);
    if (text === null) {
      await this.#failDelivery(
        delivery,
        "UNSUPPORTED_CONTENT",
        "Codex adapter currently accepts content.type=text",
      );
      return { status: "failed", code: "UNSUPPORTED_CONTENT" };
    }
    if (Buffer.byteLength(text, "utf8") > 65_536) {
      await this.#failDelivery(delivery, "CONTENT_TOO_LARGE", "Text exceeds 65536 UTF-8 bytes");
      return { status: "failed", code: "CONTENT_TOO_LARGE" };
    }
    if (intervention.expires_at && Date.parse(intervention.expires_at) <= this.now()) {
      return this.#recordTerminal(delivery, intervention, record, {
        outcomeStatus: "expired",
        appliedAt: "not_applied",
        evidenceId: `codex:${record.threadId}:expired`,
        detail: { reason: "intervention_expired_before_native_apply" },
      });
    }

    let thread;
    try {
      thread = (await this.appServer.request("thread/read", {
        threadId: record.threadId,
        includeTurns: false,
      }))?.thread;
    } catch (error) {
      return this.#retryDelivery(delivery, "CODEX_THREAD_READ_FAILED", error.message);
    }
    if (!thread) return this.#retryDelivery(delivery, "CODEX_THREAD_MISSING", "Thread was not found");

    let status = nativeStatus(thread.status);
    if (["idle", "notLoaded"].includes(status)) {
      try {
        const resumed = await this.appServer.request("thread/resume", {
          threadId: record.threadId,
          excludeTurns: true,
        });
        thread = resumed.thread;
        status = nativeStatus(thread?.status);
        await this.#upsertSession(thread);
      } catch (error) {
        return this.#retryDelivery(delivery, "CODEX_THREAD_RESUME_FAILED", error.message);
      }
    }

    if (status === "active") {
      return this.#applyToActiveThread(delivery, intervention, record, text);
    }
    if (status === "systemError") {
      return this.#retryDelivery(delivery, "CODEX_THREAD_ERROR", "Codex thread is in systemError");
    }
    if (status !== "idle") {
      return this.#retryDelivery(
        delivery,
        "CODEX_THREAD_NOT_IDLE",
        `Codex thread status is ${status || "unknown"}`,
      );
    }

    if (intervention.mode === "steer_current" && intervention.fallback !== "enqueue_next") {
      return this.#recordTerminal(delivery, intervention, record, {
        outcomeStatus: "stale_run",
        appliedAt: "not_applied",
        evidenceId: `codex:${record.threadId}:no-active-turn`,
        detail: {
          reason: "no_active_turn",
          expected_run_id: intervention.expected_run_id || null,
        },
      });
    }
    return this.#startTurn(delivery, intervention, record, text, {
      fallbackFromSteer: intervention.mode === "steer_current",
    });
  }

  async handleNotification(message) {
    const method = message?.method;
    const params = message?.params || {};
    if (!method) return;

    if (method === "thread/started" && params.thread) {
      await this.#upsertSession(params.thread);
      return;
    }
    const threadId = params.threadId || params.thread?.id;
    if (!threadId) return;
    const record = await this.#ensureSession(threadId, params.thread);
    if (!record) return;

    if (method === "thread/status/changed") {
      record.thread = { ...record.thread, status: params.status };
      record.state = sessionState(params.status);
      await this.#publishObservation(record, message, "session.state.changed", {
        state: record.state,
        native_status: params.status,
      }, { runId: this.ownedTurns.get(threadId)?.turnId || null });
      return;
    }
    if (["thread/archived", "thread/deleted", "thread/closed"].includes(method)) {
      record.state = "closed";
      await this.#publishObservation(record, message, "session.state.changed", {
        state: "closed",
        native_event: method,
      });
      return;
    }
    if (method === "thread/name/updated") {
      record.thread = { ...record.thread, name: params.threadName || null };
      await this.#upsertSession(record.thread);
      return;
    }

    if (method === "turn/started") {
      const turnId = params.turn?.id;
      if (!turnId) return;
      const pending = this.pendingByThread.get(threadId);
      if (pending) {
        this.ownedTurns.set(threadId, { turnId, interventionId: pending.intervention.id });
        this.runContexts.set(turnId, pending);
      }
      record.state = "active";
      await this.#publishObservation(record, message, "run.started", {
        status: params.turn.status,
        started_at: secondsIso(params.turn.startedAt),
      }, this.#observationContext(turnId));
      return;
    }
    if (method === "turn/completed") {
      const turn = params.turn || {};
      const type = turn.status === "failed"
        ? "run.failed"
        : turn.status === "interrupted"
          ? "run.cancelled"
          : "run.completed";
      await this.#publishObservation(record, message, type, {
        status: turn.status || "completed",
        error: turn.error || null,
        duration_ms: turn.durationMs ?? null,
        completed_at: secondsIso(turn.completedAt),
      }, this.#observationContext(turn.id));
      record.state = "idle";
      if (this.ownedTurns.get(threadId)?.turnId === turn.id) this.ownedTurns.delete(threadId);
      this.runContexts.delete(turn.id);
      this.pendingByThread.delete(threadId);
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const mapped = mapItemObservation(method, params.item);
      if (!mapped) return;
      await this.#publishObservation(
        record,
        message,
        mapped.type,
        mapped.payload,
        this.#observationContext(params.turnId),
      );
      return;
    }

    const delta = mapDeltaObservation(method, params, this.config.includeDeltas);
    if (delta) {
      await this.#publishObservation(
        record,
        message,
        delta.type,
        delta.payload,
        { ...this.#observationContext(params.turnId), transient: true },
      );
      return;
    }
    if (method === "error") {
      await this.#publishObservation(record, message, "run.error", {
        error: params.error || null,
        will_retry: Boolean(params.willRetry),
      }, this.#observationContext(params.turnId));
    }
  }

  async drainNotifications() {
    await this.notificationQueue;
  }

  async #registerAdapter(previousState) {
    this.connectionId = randomUUID();
    const result = await this.messageCenter.registerAdapter({
      ...(previousState.adapterId ? { id: previousState.adapterId } : {}),
      name: `Codex App Server (${hostname()})`,
      platform: "codex",
      native_instance_id: this.nativeInstanceId,
      adapter_contract_version: "1.0",
      native_api_version: this.nativeApiVersion,
      capabilities: [
        ...CODEX_ADAPTER_CAPABILITIES,
        ...(this.config.includeDeltas ? ["observe.deltas"] : []),
      ],
      limits: { max_inline_bytes: 65_536, concurrent_runs_per_session: 1 },
      metadata: {
        transport: "codex-app-server-stdio-jsonl",
        control_boundary: "managed-or-explicit-allowlist",
        desktop_ipc_used: false,
        discovery_policy: this.config.discoveryPolicy || "all",
        agent_instance_id: this.config.agentInstanceId || null,
      },
      connection_id: this.connectionId,
      lease_ttl_seconds: 45,
    });
    this.adapterId = result.adapter.id;
    await this.stateStore.update((state) => {
      state.adapterId = this.adapterId;
      state.connectionId = this.connectionId;
    });
  }

  async #createManagedThread() {
    const result = await this.appServer.request("thread/start", {
      cwd: this.config.workspace,
      runtimeWorkspaceRoots: [this.config.workspace],
      approvalPolicy: this.config.approvalPolicy,
      sandbox: this.config.sandbox,
      serviceName: "agent-message-center",
      ephemeral: false,
      sessionStartSource: "startup",
      threadSource: "agent-message-center",
    });
    const thread = result.thread;
    if (!thread?.id) throw new Error("thread/start returned no thread id");
    this.managedThreadIds.add(thread.id);
    await this.stateStore.update((state) => {
      state.managedThreads[thread.id] = {
        createdAt: new Date(this.now()).toISOString(),
        workspace: this.config.workspace,
      };
    });
    try {
      await this.appServer.request("thread/name/set", {
        threadId: thread.id,
        name: this.config.managedThreadName,
      });
      thread.name = this.config.managedThreadName;
    } catch (error) {
      this.logger.warn?.(`[codex-adapter] unable to name managed thread: ${error.message}`);
    }
    return thread;
  }

  async #listThreads() {
    const threads = [];
    let cursor = null;
    do {
      const result = await this.appServer.request("thread/list", {
        cursor,
        limit: Math.min(this.config.threadPageSize, this.config.maxThreads - threads.length),
        sortKey: "updated_at",
        sortDirection: "desc",
        archived: false,
      });
      threads.push(...(result?.data || []));
      cursor = result?.nextCursor || null;
    } while (cursor && threads.length < this.config.maxThreads);
    return threads.slice(0, this.config.maxThreads);
  }

  async #upsertSession(thread) {
    if (!thread?.id) return null;
    if (!this.#shouldDiscoverThread(thread)) return null;
    const controlled = this.isThreadControlled(thread.id);
    const result = await this.messageCenter.registerSession({
      adapter_id: this.adapterId,
      native_session_id: thread.id,
      name: thread.name || truncate(thread.preview, 180) || `Codex ${thread.id.slice(0, 8)}`,
      workspace: thread.cwd || null,
      state: sessionState(thread.status),
      current_run_id: this.ownedTurns.get(thread.id)?.turnId || null,
      capabilities: [
        ...(controlled ? [...OBSERVATION_CAPABILITIES, ...CONTROL_CAPABILITIES] : ["session.state.report"]),
        ...(controlled && this.config.includeDeltas ? ["observe.deltas"] : []),
      ],
      metadata: {
        native_session_tree_id: thread.sessionId || null,
        source: thread.source || null,
        model_provider: thread.modelProvider || null,
        cli_version: thread.cliVersion || null,
        native_status: nativeStatus(thread.status),
        discovery_policy: this.config.discoveryPolicy || "all",
        ephemeral: Boolean(thread.ephemeral),
        control: this.managedThreadIds.has(thread.id)
          ? "adapter_managed"
          : this.allowedThreadIds.has(thread.id)
            ? "explicit_allowlist"
            : "discovery_only",
      },
      lease_ttl_seconds: 45,
    });
    const existing = this.sessionsByThread.get(thread.id);
    const record = {
      threadId: thread.id,
      sessionId: result.session.id,
      sequence: Math.max(existing?.sequence || 0, result.session.last_sequence || 0),
      state: sessionState(thread.status),
      thread,
    };
    this.sessionsByThread.set(thread.id, record);
    this.sessionsById.set(record.sessionId, record);
    await this.stateStore.update((state) => {
      state.sessions[thread.id] = {
        sessionId: record.sessionId,
        sequence: record.sequence,
        lastSeenAt: new Date(this.now()).toISOString(),
      };
    });
    return record;
  }

  #shouldDiscoverThread(thread) {
    if (!thread?.id) return false;
    if (this.isThreadControlled(thread.id)) return true;
    const policy = this.config.discoveryPolicy || "all";
    if (policy === "all") return true;
    if (policy === "workspace") return thread.cwd === this.config.workspace;
    return false;
  }

  async #ensureSession(threadId, suppliedThread) {
    const existing = this.sessionsByThread.get(threadId);
    if (existing) return existing;
    try {
      const thread = suppliedThread || (await this.appServer.request("thread/read", {
        threadId,
        includeTurns: false,
      })).thread;
      return this.#upsertSession(thread);
    } catch (error) {
      this.#logError(`unable to register notification thread ${threadId}`, error);
      return null;
    }
  }

  async #applyToActiveThread(delivery, intervention, record, text) {
    const owned = this.ownedTurns.get(record.threadId);
    const expected = intervention.expected_run_id;
    if (
      intervention.mode !== "steer_current" ||
      !owned ||
      !expected ||
      owned.turnId !== expected
    ) {
      return this.#retryDelivery(
        delivery,
        "CODEX_THREAD_ACTIVE",
        "Active Codex turns are never taken over unless this adapter owns the expected turn",
      );
    }

    const context = { delivery, intervention, record };
    this.pendingByThread.set(record.threadId, context);
    let result;
    try {
      result = await this.appServer.request("turn/steer", {
        threadId: record.threadId,
        clientUserMessageId: intervention.id,
        input: [{ type: "text", text, text_elements: [] }],
        responsesapiClientMetadata: interventionMetadata(delivery, intervention),
        expectedTurnId: expected,
      });
    } catch (error) {
      this.pendingByThread.delete(record.threadId);
      return this.#retryDelivery(delivery, "CODEX_STEER_FAILED", error.message);
    }
    const runId = result.turnId;
    this.runContexts.set(runId, context);
    const application = {
      phase: "applied",
      deliveryId: delivery.id,
      interventionId: intervention.id,
      sessionId: record.sessionId,
      threadId: record.threadId,
      runId,
      outcomeStatus: "applied_to_current_run",
      appliedAt: "next_model_step",
      evidenceId: `codex:${record.threadId}:${runId}:turn-steer`,
      detail: { native_method: "turn/steer", expected_turn_id: expected },
    };
    await this.#rememberDelivery(delivery.id, application);
    await this.#finalizeAccepted(delivery, intervention, application);
    return { status: application.outcomeStatus, runId };
  }

  async #startTurn(delivery, intervention, record, text, { fallbackFromSteer }) {
    const context = { delivery, intervention, record };
    this.pendingByThread.set(record.threadId, context);
    let result;
    try {
      result = await this.appServer.request("turn/start", {
        threadId: record.threadId,
        clientUserMessageId: intervention.id,
        input: [{ type: "text", text, text_elements: [] }],
        responsesapiClientMetadata: interventionMetadata(delivery, intervention),
      });
    } catch (error) {
      this.pendingByThread.delete(record.threadId);
      return this.#retryDelivery(delivery, "CODEX_TURN_START_FAILED", error.message);
    }
    const runId = result?.turn?.id;
    if (!runId) {
      this.pendingByThread.delete(record.threadId);
      return this.#retryDelivery(delivery, "CODEX_INVALID_RESPONSE", "turn/start returned no turn id");
    }
    this.ownedTurns.set(record.threadId, { turnId: runId, interventionId: intervention.id });
    this.runContexts.set(runId, context);
    record.state = "active";
    const application = {
      phase: "applied",
      deliveryId: delivery.id,
      interventionId: intervention.id,
      sessionId: record.sessionId,
      threadId: record.threadId,
      runId,
      outcomeStatus: "scheduled_for_next_turn",
      appliedAt: "turn_start",
      evidenceId: `codex:${record.threadId}:${runId}:turn-start`,
      detail: {
        native_method: "turn/start",
        fallback_from_steer: Boolean(fallbackFromSteer),
      },
    };
    await this.#rememberDelivery(delivery.id, application);
    await this.#finalizeAccepted(delivery, intervention, application);
    return { status: application.outcomeStatus, runId };
  }

  async #recordTerminal(delivery, intervention, record, application) {
    const stored = {
      phase: "terminal",
      deliveryId: delivery.id,
      interventionId: intervention.id,
      sessionId: record.sessionId,
      threadId: record.threadId,
      runId: null,
      ...application,
    };
    await this.#rememberDelivery(delivery.id, stored);
    await this.#finalizeAccepted(delivery, intervention, stored);
    return { status: stored.outcomeStatus, runId: null };
  }

  async #rememberDelivery(deliveryId, application) {
    await this.stateStore.update((state) => {
      state.deliveries[deliveryId] = {
        ...application,
        acknowledged: false,
        outcomePublished: false,
        recordedAt: new Date(this.now()).toISOString(),
      };
    });
  }

  async #finalizeAccepted(delivery, intervention, application) {
    await this.messageCenter.acknowledgeDelivery(delivery.id, {
      lease_token: delivery.lease_token,
      status: "accepted",
      run_id: application.runId || null,
    });
    await this.stateStore.update((state) => {
      if (state.deliveries[delivery.id]) state.deliveries[delivery.id].acknowledged = true;
    });
    await this.messageCenter.publishOutcome({
      idempotency_key: `${delivery.id}:${application.outcomeStatus}`,
      intervention_id: intervention.id,
      delivery_id: delivery.id,
      adapter_id: this.adapterId,
      session_id: application.sessionId,
      run_id: application.runId || null,
      status: application.outcomeStatus,
      applied_at: application.appliedAt,
      evidence_id: application.evidenceId,
      detail: application.detail || {},
      occurred_at: new Date(this.now()).toISOString(),
    });
    await this.stateStore.update((state) => {
      if (state.deliveries[delivery.id]) state.deliveries[delivery.id].outcomePublished = true;
    });
  }

  async #recoverOutcomes() {
    const deliveries = Object.values(this.stateStore.snapshot().deliveries || {});
    for (const application of deliveries) {
      if (!application.acknowledged || application.outcomePublished) continue;
      try {
        await this.messageCenter.publishOutcome({
          idempotency_key: `${application.deliveryId}:${application.outcomeStatus}`,
          intervention_id: application.interventionId,
          delivery_id: application.deliveryId,
          adapter_id: this.adapterId,
          session_id: application.sessionId,
          run_id: application.runId || null,
          status: application.outcomeStatus,
          applied_at: application.appliedAt,
          evidence_id: application.evidenceId,
          detail: application.detail || {},
          occurred_at: application.recordedAt || new Date(this.now()).toISOString(),
        });
        await this.stateStore.update((state) => {
          if (state.deliveries[application.deliveryId]) {
            state.deliveries[application.deliveryId].outcomePublished = true;
          }
        });
      } catch (error) {
        this.#logError(`outcome recovery failed for ${application.deliveryId}`, error);
      }
    }
  }

  async #retryDelivery(delivery, code, message) {
    await this.messageCenter.acknowledgeDelivery(delivery.id, {
      lease_token: delivery.lease_token,
      status: "retry",
      retry_after_ms: this.config.busyRetryMs,
      error: { code, message },
    });
    return { status: "retry", code };
  }

  async #failDelivery(delivery, code, message) {
    await this.messageCenter.acknowledgeDelivery(delivery.id, {
      lease_token: delivery.lease_token,
      status: "failed",
      error: { code, message },
    });
  }

  async #publishObservation(record, nativeEvent, type, payload, options = {}) {
    const evidence = observationEvidence(nativeEvent, type);
    if (this.processedEvents.has(evidence)) return;
    this.processedEvents.add(evidence);
    const sequence = record.sequence + 1;
    const context = options.context || {};
    try {
      await this.messageCenter.publishObservation({
        idempotency_key: `codex:${sha256(evidence).slice(0, 48)}`,
        adapter_id: this.adapterId,
        session_id: record.sessionId,
        run_id: options.runId ?? context.runId ?? null,
        sequence,
        type,
        payload,
        causation_id: context.interventionId || null,
        intervention_id: context.interventionId || null,
        transient: Boolean(options.transient),
        occurred_at: new Date(nativeEvent.emittedAtMs || this.now()).toISOString(),
      });
      record.sequence = sequence;
      await this.stateStore.update((state) => {
        const stored = state.sessions[record.threadId];
        if (stored) stored.sequence = Math.max(stored.sequence || 0, sequence);
      });
    } catch (error) {
      this.processedEvents.delete(evidence);
      throw error;
    }
  }

  #observationContext(runId) {
    const context = this.runContexts.get(runId);
    return {
      runId: runId || null,
      context: context ? { interventionId: context.intervention.id } : {},
    };
  }

  #bindAppServer() {
    if (this.bound || typeof this.appServer.on !== "function") return;
    this.bound = true;
    this.appServer.on("notification", (message) => {
      this.notificationQueue = this.notificationQueue
        .then(() => this.handleNotification(message))
        .catch((error) => this.#logError(`notification ${message.method} failed`, error));
    });
    this.appServer.on("request", (message, responder) => {
      this.#handleServerRequest(message, responder);
    });
    this.appServer.on("protocolError", (error) => this.#logError("protocol error", error));
    this.appServer.on("serverExit", (error) => this.#logError("app-server exited", error));
  }

  #handleServerRequest(message, responder) {
    const method = message.method;
    if (method === "currentTime/read") {
      responder.result({ currentTimeAt: Math.floor(this.now() / 1000) });
      return;
    }
    if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(method)) {
      responder.result({ decision: "decline" });
    } else if (["execCommandApproval", "applyPatchApproval"].includes(method)) {
      responder.result({ decision: { denied: { rejection: "No interactive approver is attached" } } });
    } else if (method === "mcpServer/elicitation/request") {
      responder.result({ action: "decline", content: null, _meta: null });
    } else {
      responder.error(-32_601, `Unsupported interactive server request: ${method}`);
    }
    const params = message.params || {};
    const threadId = params.threadId;
    if (threadId) {
      this.notificationQueue = this.notificationQueue
        .then(async () => {
          const record = await this.#ensureSession(threadId);
          if (record) {
            await this.#publishObservation(record, message, "permission.requested", {
              native_method: method,
              resolution: "declined_no_interactive_approver",
            }, this.#observationContext(params.turnId));
          }
        })
        .catch((error) => this.#logError(`server request observation ${method} failed`, error));
    }
  }

  async #pollLoop(signal) {
    while (!signal.aborted && !this.stopping) {
      try {
        await this.pollOnce();
      } catch (error) {
        this.#logError("delivery poll failed", error);
      }
      try {
        await sleep(this.config.deliveryPollIntervalMs, signal);
      } catch {
        break;
      }
    }
  }

  #withSessionLock(sessionId, operation) {
    const previous = this.sessionLocks.get(sessionId) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.sessionLocks.set(sessionId, current);
    return current.finally(() => {
      if (this.sessionLocks.get(sessionId) === current) this.sessionLocks.delete(sessionId);
    });
  }

  #logError(message, error) {
    this.logger.error?.(`[codex-adapter] ${message}: ${error?.message || error}`);
  }
}

function nativeStatus(status) {
  return typeof status === "string" ? status : status?.type || "unknown";
}

function sessionState(status) {
  const type = nativeStatus(status);
  if (type === "active") return "active";
  if (type === "systemError") return "error";
  return "idle";
}

function interventionText(intervention) {
  const content = intervention?.content;
  return content?.type === "text" && typeof content.text === "string" ? content.text : null;
}

function interventionMetadata(delivery, intervention) {
  return {
    "agent_message_center.intervention_id": intervention.id,
    "agent_message_center.delivery_id": delivery.id,
    "agent_message_center.source": String(intervention.source || "unknown"),
  };
}

function mapItemObservation(method, item) {
  if (!item?.type) return null;
  const completed = method === "item/completed";
  if (item.type === "userMessage" && completed) {
    return {
      type: "user.message.created",
      payload: { native_item_id: item.id, content: compactUserInput(item.content) },
    };
  }
  if (item.type === "agentMessage" && completed) {
    return {
      type: "assistant.message.completed",
      payload: {
        native_item_id: item.id,
        text: truncate(item.text, 65_536),
        phase: item.phase || null,
      },
    };
  }
  if (item.type === "reasoning" && completed) {
    return {
      type: "reasoning.summary",
      payload: {
        native_item_id: item.id,
        summary: (item.summary || []).slice(0, 32).map((part) => truncate(part, 8_192)),
      },
    };
  }
  if (item.type === "plan" && completed) {
    return {
      type: "assistant.plan.completed",
      payload: { native_item_id: item.id, text: truncate(item.text, 32_768) },
    };
  }
  if (item.type === "contextCompaction" && completed) {
    return { type: "context.compaction.completed", payload: { native_item_id: item.id } };
  }
  if (isToolItem(item.type)) {
    return {
      type: completed ? "tool.call.completed" : "tool.call.started",
      payload: toolPayload(item),
    };
  }
  return null;
}

function mapDeltaObservation(method, params, enabled) {
  if (!enabled) return null;
  const base = { native_item_id: params.itemId, delta: truncate(params.delta, 16_384) };
  if (method === "item/agentMessage/delta") {
    return { type: "assistant.message.delta", payload: base };
  }
  if (method === "item/reasoning/summaryTextDelta") {
    return {
      type: "reasoning.delta",
      payload: { ...base, summary_index: params.summaryIndex ?? null },
    };
  }
  if (["item/commandExecution/outputDelta", "item/fileChange/outputDelta"].includes(method)) {
    return { type: "tool.call.output.delta", payload: base };
  }
  return null;
}

function isToolItem(type) {
  return [
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "dynamicToolCall",
    "collabAgentToolCall",
    "webSearch",
    "imageGeneration",
  ].includes(type);
}

function toolPayload(item) {
  const payload = {
    native_item_id: item.id || null,
    native_type: item.type,
    tool_name: item.tool || item.type,
    status: item.status || null,
  };
  if (item.type === "commandExecution") {
    payload.command = truncate(item.command, 16_384);
    payload.cwd = item.cwd || null;
    payload.exit_code = item.exitCode ?? null;
    payload.output = truncate(item.aggregatedOutput, 32_768);
  } else if (item.type === "fileChange") {
    payload.changes = (item.changes || []).slice(0, 100).map((change) => ({
      path: change.path,
      kind: change.kind,
      diff: truncate(change.diff, 16_384),
    }));
    payload.changes_truncated = (item.changes || []).length > 100;
  } else if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    payload.server = item.server || item.namespace || null;
    payload.arguments = compactJson(item.arguments ?? null, 32_768);
    payload.error = compactJson(item.error || null, 8_192);
    payload.duration_ms = item.durationMs ?? null;
  } else if (item.type === "collabAgentToolCall") {
    payload.receiver_thread_ids = item.receiverThreadIds || [];
  }
  return payload;
}

function compactUserInput(items) {
  return (items || []).map((item) => {
    if (item.type === "text") return { type: "text", text: truncate(item.text, 65_536) };
    if (item.type === "image" || item.type === "audio") {
      return { type: item.type, url: truncate(item.url, 8_192) };
    }
    if (item.type === "localImage" || item.type === "localAudio") {
      return { type: item.type, path: item.path };
    }
    return { type: item.type, name: item.name || null, path: item.path || null };
  });
}

function compactJson(value, maximum) {
  if (value === null || value === undefined) return null;
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return { truncated: true, preview: "[unserializable native value]" };
  }
  if (encoded.length <= maximum) return value;
  return { truncated: true, preview: truncate(encoded, maximum) };
}

function observationEvidence(event, type) {
  const params = event.params || {};
  const itemId = params.item?.id || params.itemId || "";
  const turnId = params.turn?.id || params.turnId || "";
  const threadId = params.thread?.id || params.threadId || "";
  const time = event.emittedAtMs || "";
  const deltaHash = params.delta ? sha256(params.delta).slice(0, 16) : "";
  return [event.method, type, threadId, turnId, itemId, time, deltaHash].join(":");
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function truncate(value, maximum) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length <= maximum ? text : `${text.slice(0, maximum - 1)}…`;
}

function secondsIso(value) {
  return typeof value === "number" ? new Date(value * 1000).toISOString() : null;
}

function chunk(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function mapLimit(items, concurrency, mapper) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await mapper(queue.shift());
  });
  await Promise.all(workers);
}

function sleep(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("aborted"));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
