import type {
  AgentInstanceRow,
  AdapterRow,
  AutomationExecutionRow,
  AutomationRow,
  DeliveryRow,
  EventRow,
  InterventionRow,
  ObservationRow,
  OutcomeRow,
  RunnerRow,
  RoutingJobRow,
  SessionRow,
} from "@/db/schema";
import type { JsonObject, JsonValue } from "@/lib/http-api";

export const ADAPTER_CONTRACT_VERSION = "1.0";
export const DEFAULT_LEASE_SECONDS = 45;
export const DEFAULT_DELIVERY_LEASE_SECONDS = 30;
export const DEFAULT_INTERVENTION_TTL_SECONDS = 86_400;
export const DEFAULT_EVENT_ROUTING_TTL_SECONDS = 86_400;

export const ADAPTER_PLATFORMS = ["opencode", "codex", "claude-code", "custom"] as const;
export const AGENT_INSTANCE_MODES = ["managed", "attach"] as const;
export const AGENT_INSTANCE_DESIRED_STATES = ["running", "stopped"] as const;
export const AGENT_INSTANCE_RUNTIME_STATES = [
  "pending",
  "starting",
  "running",
  "stopping",
  "stopped",
  "error",
  "offline",
] as const;
export const SESSION_DISCOVERY_POLICIES = [
  "managed_only",
  "workspace",
  "allowlist",
  "all",
] as const;
export const SESSION_STATES = ["idle", "active", "waiting", "error", "offline", "closed"] as const;
export const INTERVENTION_MODES = ["enqueue_next", "steer_current"] as const;
export const INTERVENTION_EXPECTATIONS = ["none", "applied", "response"] as const;
export const INTERVENTION_FALLBACKS = ["reject", "enqueue_next"] as const;
export const DELIVERY_ACK_STATUSES = ["accepted", "retry", "failed"] as const;
export const OUTCOME_STATUSES = [
  "applied_to_current_run",
  "scheduled_for_next_turn",
  "not_applied",
  "unsupported",
  "stale_run",
  "expired",
  "unknown",
] as const;
export const AUTOMATION_SESSION_POLICIES = ["reuse_only", "reuse_or_create"] as const;

export function iso(milliseconds: number | null): string | null {
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

export function parseStoredJson(value: string): JsonValue {
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return {};
  }
}

export function adapterView(row: AdapterRow, now = Date.now()): JsonObject {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    native_instance_id: row.nativeInstanceId,
    adapter_contract_version: row.adapterContractVersion,
    native_api_version: row.nativeApiVersion,
    capabilities: parseStoredJson(row.capabilitiesJson),
    limits: parseStoredJson(row.limitsJson),
    metadata: parseStoredJson(row.metadataJson),
    status: row.leaseExpiresAt <= now ? "offline" : row.status,
    connection_id: row.connectionId,
    last_heartbeat_at: iso(row.lastHeartbeatAt),
    lease_expires_at: iso(row.leaseExpiresAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function sessionView(row: SessionRow, now = Date.now()): JsonObject {
  return {
    id: row.id,
    address: `session://local/${row.id}`,
    adapter_id: row.adapterId,
    native_session_id: row.nativeSessionId,
    name: row.name,
    workspace: row.workspace,
    state: row.leaseExpiresAt <= now && row.state !== "closed" ? "offline" : row.state,
    current_run_id: row.currentRunId,
    last_sequence: row.lastSequence,
    capabilities: parseStoredJson(row.capabilitiesJson),
    metadata: parseStoredJson(row.metadataJson),
    last_seen_at: iso(row.lastSeenAt),
    lease_expires_at: iso(row.leaseExpiresAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function interventionView(row: InterventionRow): JsonObject {
  return {
    id: row.id,
    idempotency_key: row.idempotencyKey,
    session_id: row.sessionId,
    target: { type: "session", session_id: row.sessionId },
    source: row.source,
    mode: row.mode,
    expect: row.expect,
    content: parseStoredJson(row.contentJson),
    expected_run_id: row.expectedRunId,
    after_sequence: row.afterSequence,
    fallback: row.fallback,
    priority: row.priority,
    status: row.status,
    expiresat: iso(row.expiresAt),
    metadata: parseStoredJson(row.metadataJson),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function deliveryView(row: DeliveryRow): JsonObject {
  return {
    id: row.id,
    intervention_id: row.interventionId,
    adapter_id: row.adapterId,
    session_id: row.sessionId,
    status: row.status,
    attempt: row.attempt,
    available_at: iso(row.availableAt),
    lease_token: row.leaseToken,
    lease_expires_at: iso(row.leaseExpiresAt),
    accepted_at: iso(row.acceptedAt),
    error:
      row.lastErrorCode || row.lastErrorMessage
        ? { code: row.lastErrorCode, message: row.lastErrorMessage }
        : null,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function observationView(row: ObservationRow): JsonObject {
  return {
    id: row.id,
    idempotency_key: row.idempotencyKey,
    adapter_id: row.adapterId,
    session_id: row.sessionId,
    run_id: row.runId,
    sequence: row.sequence,
    type: row.type,
    payload: parseStoredJson(row.payloadJson),
    causation_id: row.causationId,
    intervention_id: row.interventionId,
    transient: row.transient,
    occurred_at: iso(row.occurredAt),
    created_at: iso(row.createdAt),
  };
}

export function outcomeView(row: OutcomeRow): JsonObject {
  return {
    id: row.id,
    idempotency_key: row.idempotencyKey,
    intervention_id: row.interventionId,
    delivery_id: row.deliveryId,
    adapter_id: row.adapterId,
    session_id: row.sessionId,
    run_id: row.runId,
    status: row.status,
    applied_at: row.appliedAt,
    evidence_id: row.evidenceId,
    detail: parseStoredJson(row.detailJson),
    occurred_at: iso(row.occurredAt),
    created_at: iso(row.createdAt),
  };
}

export function externalEventView(row: EventRow): JsonObject {
  return {
    specversion: "1.0",
    id: row.id,
    source: row.source,
    type: row.type,
    subject: row.subject,
    time: iso(row.occurredAt),
    datacontenttype: "application/json",
    data: parseStoredJson(row.dataJson),
    target: row.targetSessionId
      ? { type: "session", session_id: row.targetSessionId }
      : null,
    extensions: parseStoredJson(row.extensionsJson),
    status: row.status,
    intervention_id: row.interventionId,
    expires_at: iso(row.expiresAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function observationEventView(row: ObservationRow): JsonObject {
  return {
    specversion: "1.0",
    id: row.id,
    source: `agent://${row.adapterId}`,
    type: row.type,
    subject: `session/${row.sessionId}`,
    time: iso(row.occurredAt),
    datacontenttype: "application/json",
    data: parseStoredJson(row.payloadJson),
    target: null,
    extensions: {
      origin: "agent",
      adapter_id: row.adapterId,
      session_id: row.sessionId,
      run_id: row.runId,
      sequence: row.sequence,
      causation_id: row.causationId,
      intervention_id: row.interventionId,
      transient: row.transient,
    },
    status: "observed",
    intervention_id: row.interventionId,
    created_at: iso(row.createdAt),
    updated_at: iso(row.createdAt),
  };
}

export function runnerView(row: RunnerRow, now = Date.now()): JsonObject {
  return {
    id: row.id,
    native_runner_id: row.nativeRunnerId,
    name: row.name,
    os: row.os,
    arch: row.arch,
    version: row.version,
    capabilities: parseStoredJson(row.capabilitiesJson),
    metadata: parseStoredJson(row.metadataJson),
    status: row.leaseExpiresAt <= now ? "offline" : row.status,
    connection_id: row.connectionId,
    last_heartbeat_at: iso(row.lastHeartbeatAt),
    lease_expires_at: iso(row.leaseExpiresAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function agentInstanceView(row: AgentInstanceRow, runnerOnline = true): JsonObject {
  return {
    id: row.id,
    runner_id: row.runnerId,
    adapter_id: row.adapterId,
    name: row.name,
    platform: row.platform,
    mode: row.mode,
    workspace: row.workspace,
    discovery_policy: row.discoveryPolicy,
    desired_state: row.desiredState,
    runtime_state:
      runnerOnline || row.desiredState === "stopped" ? row.runtimeState : "offline",
    config: parseStoredJson(row.configJson),
    error: row.lastError ? { message: row.lastError } : null,
    started_at: iso(row.startedAt),
    stopped_at: iso(row.stoppedAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function automationView(row: AutomationRow): JsonObject {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    when: {
      event_type: row.eventType,
      source_session_id: row.sourceSessionId,
      source_prefix: row.sourcePrefix,
      subject_prefix: row.subjectPrefix,
    },
    action: {
      type: "send_message",
      target_session_id: row.targetSessionId,
      target_agent_instance_id: row.targetAgentInstanceId,
      session_policy: row.sessionPolicy,
      message_template: row.messageTemplate,
      coalesce_key_template: row.coalesceKeyTemplate,
      coalesce_ttl_seconds: row.coalesceTtlSeconds,
      delivery_ttl_seconds: row.deliveryTtlSeconds,
    },
    max_hops: row.maxHops,
    last_triggered_at: iso(row.lastTriggeredAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function routingJobView(row: RoutingJobRow): JsonObject {
  return {
    id: row.id,
    event_id: row.eventId,
    status: row.status,
    attempt: row.attempt,
    available_at: iso(row.availableAt),
    lease_expires_at: iso(row.leaseExpiresAt),
    error: row.lastErrorCode || row.lastErrorMessage
      ? { code: row.lastErrorCode, message: row.lastErrorMessage }
      : null,
    completed_at: iso(row.completedAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function automationExecutionView(row: AutomationExecutionRow): JsonObject {
  return {
    id: row.id,
    routing_job_id: row.routingJobId,
    event_id: row.eventId,
    automation_id: row.automationId,
    status: row.status,
    attempt: row.attempt,
    available_at: iso(row.availableAt),
    target_agent_instance_id: row.targetAgentInstanceId,
    resolved_session_id: row.resolvedSessionId,
    intervention_id: row.interventionId,
    coalesce_key: row.coalesceKey,
    error: row.lastErrorCode || row.lastErrorMessage
      ? { code: row.lastErrorCode, message: row.lastErrorMessage }
      : null,
    completed_at: iso(row.completedAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

export function json(value: JsonValue): string {
  return JSON.stringify(value);
}
