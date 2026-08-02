import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Timestamps are stored as Unix milliseconds. JSON values are stored as text
 * so the protocol can evolve without requiring a migration for every optional
 * capability or payload field.
 */
export const adapters = sqliteTable(
  "adapters",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    nativeInstanceId: text("native_instance_id").notNull(),
    adapterContractVersion: text("adapter_contract_version").notNull(),
    nativeApiVersion: text("native_api_version"),
    capabilitiesJson: text("capabilities_json").notNull().default("[]"),
    limitsJson: text("limits_json").notNull().default("{}"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    status: text("status").notNull().default("online"),
    connectionId: text("connection_id"),
    lastHeartbeatAt: integer("last_heartbeat_at").notNull(),
    leaseExpiresAt: integer("lease_expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_adapters_platform_native_instance").on(
      table.platform,
      table.nativeInstanceId,
    ),
    index("idx_adapters_lease_expires_at").on(table.leaseExpiresAt),
    index("idx_adapters_platform_updated_at").on(table.platform, table.updatedAt),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    adapterId: text("adapter_id")
      .notNull()
      .references(() => adapters.id, { onDelete: "cascade" }),
    nativeSessionId: text("native_session_id").notNull(),
    name: text("name"),
    workspace: text("workspace"),
    state: text("state").notNull().default("idle"),
    currentRunId: text("current_run_id"),
    lastSequence: integer("last_sequence").notNull().default(0),
    capabilitiesJson: text("capabilities_json").notNull().default("[]"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    lastSeenAt: integer("last_seen_at").notNull(),
    leaseExpiresAt: integer("lease_expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_sessions_adapter_native_session").on(
      table.adapterId,
      table.nativeSessionId,
    ),
    index("idx_sessions_adapter_updated_at").on(table.adapterId, table.updatedAt),
    index("idx_sessions_state_lease").on(table.state, table.leaseExpiresAt),
  ],
);

export const interventions = sqliteTable(
  "interventions",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key"),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    source: text("source").notNull().default("local"),
    mode: text("mode").notNull(),
    expect: text("expect").notNull().default("applied"),
    contentJson: text("content_json").notNull(),
    expectedRunId: text("expected_run_id"),
    afterSequence: integer("after_sequence"),
    fallback: text("fallback").notNull().default("reject"),
    priority: integer("priority").notNull().default(5),
    status: text("status").notNull().default("queued"),
    expiresAt: integer("expires_at").notNull(),
    metadataJson: text("metadata_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_interventions_idempotency_key").on(table.idempotencyKey),
    index("idx_interventions_session_created_at").on(table.sessionId, table.createdAt),
    index("idx_interventions_status_expires_at").on(table.status, table.expiresAt),
  ],
);

export const deliveries = sqliteTable(
  "deliveries",
  {
    id: text("id").primaryKey(),
    interventionId: text("intervention_id")
      .notNull()
      .references(() => interventions.id, { onDelete: "cascade" }),
    adapterId: text("adapter_id")
      .notNull()
      .references(() => adapters.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("queued"),
    attempt: integer("attempt").notNull().default(0),
    availableAt: integer("available_at").notNull(),
    leaseToken: text("lease_token"),
    leaseExpiresAt: integer("lease_expires_at"),
    acceptedAt: integer("accepted_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_deliveries_intervention").on(table.interventionId),
    index("idx_deliveries_adapter_poll").on(
      table.adapterId,
      table.status,
      table.availableAt,
    ),
    index("idx_deliveries_session_created_at").on(table.sessionId, table.createdAt),
    index("idx_deliveries_lease_expires_at").on(table.leaseExpiresAt),
  ],
);

export const observations = sqliteTable(
  "observations",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key"),
    adapterId: text("adapter_id")
      .notNull()
      .references(() => adapters.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    sequence: integer("sequence").notNull(),
    type: text("type").notNull(),
    payloadJson: text("payload_json").notNull().default("{}"),
    causationId: text("causation_id"),
    interventionId: text("intervention_id").references(() => interventions.id, {
      onDelete: "set null",
    }),
    transient: integer("transient", { mode: "boolean" }).notNull().default(false),
    occurredAt: integer("occurred_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_observations_session_sequence").on(table.sessionId, table.sequence),
    uniqueIndex("uq_observations_idempotency_key").on(table.idempotencyKey),
    index("idx_observations_session_sequence").on(table.sessionId, table.sequence),
    index("idx_observations_session_occurred_at").on(table.sessionId, table.occurredAt),
    index("idx_observations_run_sequence").on(table.runId, table.sequence),
    index("idx_observations_type_occurred_at").on(table.type, table.occurredAt),
  ],
);

export const outcomes = sqliteTable(
  "outcomes",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key"),
    interventionId: text("intervention_id")
      .notNull()
      .references(() => interventions.id, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").references(() => deliveries.id, {
      onDelete: "set null",
    }),
    adapterId: text("adapter_id")
      .notNull()
      .references(() => adapters.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    status: text("status").notNull(),
    appliedAt: text("applied_at"),
    evidenceId: text("evidence_id"),
    detailJson: text("detail_json").notNull().default("{}"),
    occurredAt: integer("occurred_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_outcomes_idempotency_key").on(table.idempotencyKey),
    index("idx_outcomes_intervention_occurred_at").on(
      table.interventionId,
      table.occurredAt,
    ),
    index("idx_outcomes_session_occurred_at").on(table.sessionId, table.occurredAt),
  ],
);

/** Connector-originated CloudEvents. Agent-originated events remain observations. */
export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key"),
    source: text("source").notNull(),
    type: text("type").notNull(),
    subject: text("subject"),
    targetSessionId: text("target_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    dataJson: text("data_json").notNull().default("{}"),
    extensionsJson: text("extensions_json").notNull().default("{}"),
    status: text("status").notNull().default("received"),
    interventionId: text("intervention_id").references(() => interventions.id, {
      onDelete: "set null",
    }),
    /** Routing deadline. The event remains queryable after this instant. */
    expiresAt: integer("expires_at"),
    occurredAt: integer("occurred_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_events_idempotency_key").on(table.idempotencyKey),
    index("idx_events_type_occurred_at").on(table.type, table.occurredAt),
    index("idx_events_source_occurred_at").on(table.source, table.occurredAt),
    index("idx_events_target_occurred_at").on(table.targetSessionId, table.occurredAt),
  ],
);

export const runners = sqliteTable(
  "runners",
  {
    id: text("id").primaryKey(),
    nativeRunnerId: text("native_runner_id").notNull(),
    name: text("name").notNull(),
    os: text("os").notNull(),
    arch: text("arch").notNull(),
    version: text("version").notNull(),
    capabilitiesJson: text("capabilities_json").notNull().default("[]"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    status: text("status").notNull().default("online"),
    connectionId: text("connection_id").notNull(),
    lastHeartbeatAt: integer("last_heartbeat_at").notNull(),
    leaseExpiresAt: integer("lease_expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_runners_native_runner_id").on(table.nativeRunnerId),
    index("idx_runners_lease_expires_at").on(table.leaseExpiresAt),
    index("idx_runners_updated_at").on(table.updatedAt),
  ],
);

export const agentInstances = sqliteTable(
  "agent_instances",
  {
    id: text("id").primaryKey(),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    adapterId: text("adapter_id").references(() => adapters.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    platform: text("platform").notNull(),
    mode: text("mode").notNull().default("managed"),
    workspace: text("workspace").notNull(),
    discoveryPolicy: text("discovery_policy").notNull().default("managed_only"),
    desiredState: text("desired_state").notNull().default("stopped"),
    runtimeState: text("runtime_state").notNull().default("stopped"),
    configJson: text("config_json").notNull().default("{}"),
    lastError: text("last_error"),
    startedAt: integer("started_at"),
    stoppedAt: integer("stopped_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("idx_agent_instances_runner_updated_at").on(table.runnerId, table.updatedAt),
    index("idx_agent_instances_platform_updated_at").on(table.platform, table.updatedAt),
    index("idx_agent_instances_desired_state").on(table.desiredState, table.runtimeState),
  ],
);

export const automations = sqliteTable(
  "automations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    eventType: text("event_type").notNull(),
    sourceSessionId: text("source_session_id").references(() => sessions.id, {
      onDelete: "cascade",
    }),
    sourcePrefix: text("source_prefix"),
    subjectPrefix: text("subject_prefix"),
    targetSessionId: text("target_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    targetAgentInstanceId: text("target_agent_instance_id").references(
      () => agentInstances.id,
      { onDelete: "set null" },
    ),
    sessionPolicy: text("session_policy").notNull().default("reuse_only"),
    messageTemplate: text("message_template").notNull(),
    coalesceKeyTemplate: text("coalesce_key_template"),
    coalesceTtlSeconds: integer("coalesce_ttl_seconds").notNull().default(0),
    deliveryTtlSeconds: integer("delivery_ttl_seconds").notNull().default(86_400),
    maxHops: integer("max_hops").notNull().default(3),
    lastTriggeredAt: integer("last_triggered_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("idx_automations_event_source").on(
      table.enabled,
      table.eventType,
      table.sourceSessionId,
    ),
    index("idx_automations_target_updated_at").on(table.targetSessionId, table.updatedAt),
    index("idx_automations_agent_target_updated_at").on(
      table.targetAgentInstanceId,
      table.updatedAt,
    ),
  ],
);

/** Durable outbox row for routing an external Event. */
export const routingJobs = sqliteTable(
  "routing_jobs",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    availableAt: integer("available_at").notNull(),
    leaseToken: text("lease_token"),
    leaseExpiresAt: integer("lease_expires_at"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    completedAt: integer("completed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_routing_jobs_event").on(table.eventId),
    index("idx_routing_jobs_poll").on(table.status, table.availableAt),
    index("idx_routing_jobs_lease").on(table.leaseExpiresAt),
  ],
);

/** Per-rule execution isolates failures and is the idempotency boundary for fan-out. */
export const automationExecutions = sqliteTable(
  "automation_executions",
  {
    id: text("id").primaryKey(),
    routingJobId: text("routing_job_id")
      .notNull()
      .references(() => routingJobs.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    automationId: text("automation_id").notNull(),
    status: text("status").notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    availableAt: integer("available_at").notNull(),
    targetAgentInstanceId: text("target_agent_instance_id"),
    resolvedSessionId: text("resolved_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    interventionId: text("intervention_id").references(() => interventions.id, {
      onDelete: "set null",
    }),
    coalesceKey: text("coalesce_key"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    completedAt: integer("completed_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_automation_executions_event_rule").on(
      table.eventId,
      table.automationId,
    ),
    index("idx_automation_executions_job").on(table.routingJobId, table.status),
    index("idx_automation_executions_retry").on(table.status, table.availableAt),
  ],
);

/** Time-bounded coalescing claim shared by all executions of one rule. */
export const routingCoalesces = sqliteTable(
  "routing_coalesces",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id").notNull(),
    coalesceKey: text("coalesce_key").notNull(),
    ownerEventId: text("owner_event_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
    interventionId: text("intervention_id").references(() => interventions.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_routing_coalesces_rule_key").on(table.automationId, table.coalesceKey),
    index("idx_routing_coalesces_expires_at").on(table.expiresAt),
  ],
);

export type AdapterRow = typeof adapters.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type InterventionRow = typeof interventions.$inferSelect;
export type DeliveryRow = typeof deliveries.$inferSelect;
export type ObservationRow = typeof observations.$inferSelect;
export type OutcomeRow = typeof outcomes.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type RunnerRow = typeof runners.$inferSelect;
export type AgentInstanceRow = typeof agentInstances.$inferSelect;
export type AutomationRow = typeof automations.$inferSelect;
export type RoutingJobRow = typeof routingJobs.$inferSelect;
export type AutomationExecutionRow = typeof automationExecutions.$inferSelect;
export type RoutingCoalesceRow = typeof routingCoalesces.$inferSelect;
