import { and, asc, desc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { getD1, getDb } from "@/db";
import {
  adapters,
  agentInstances,
  automationExecutions,
  automations,
  events,
  routingCoalesces,
  routingJobs,
  sessions,
  type AutomationRow,
  type EventRow,
  type RoutingJobRow,
} from "@/db/schema";
import { ApiError, makeId } from "@/lib/http-api";
import {
  directMessageText,
  queueMessage,
  renderMessageTemplate,
  type RoutedEvent,
} from "@/lib/event-routing";
import { parseStoredJson } from "@/lib/message-center";
import {
  automationMatchesEvent,
  coalesceClaimDisposition,
  effectiveDeliveryDeadline,
  eventRoutingDeadline,
  normalizeCoalesceKey,
  routingFailureDisposition,
  selectAgentSession,
} from "@/lib/routing-policy.mjs";

const ROUTING_LEASE_MS = 30_000;

class RoutingRetryError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "RoutingRetryError";
  }
}

export type RoutingBatchResult = {
  claimed: number;
  completed: number;
  pending: number;
  failed: number;
};

/**
 * Claims and processes durable Event routing jobs. It is safe for multiple
 * workers to call this concurrently: the job lease and per-rule unique key
 * make processing at-least-once while Intervention creation is idempotent.
 */
export async function processRoutingJobs({
  limit = 20,
  eventId = null,
}: {
  limit?: number;
  eventId?: string | null;
} = {}): Promise<RoutingBatchResult> {
  const jobs = await claimJobs(Math.max(1, Math.min(limit, 100)), eventId);
  const result: RoutingBatchResult = { claimed: jobs.length, completed: 0, pending: 0, failed: 0 };
  for (const job of jobs) {
    try {
      const status = await processJob(job);
      if (status === "pending") result.pending += 1;
      else if (status === "failed") result.failed += 1;
      else result.completed += 1;
    } catch (error) {
      await retryWholeJob(job, error);
      result.pending += 1;
    }
  }
  return result;
}

export async function drainRoutingJobsBestEffort(limit = 20): Promise<void> {
  try {
    await processRoutingJobs({ limit });
  } catch (error) {
    console.warn("routing worker drain failed", errorMessage(error));
  }
}

async function claimJobs(limit: number, eventId: string | null): Promise<RoutingJobRow[]> {
  const db = getDb();
  const now = Date.now();
  const candidates = await db.select().from(routingJobs).where(and(
    eventId ? eq(routingJobs.eventId, eventId) : undefined,
    lte(routingJobs.availableAt, now),
    or(
      inArray(routingJobs.status, ["pending", "retry"]),
      and(eq(routingJobs.status, "processing"), lte(routingJobs.leaseExpiresAt, now)),
    ),
  )).orderBy(asc(routingJobs.availableAt), asc(routingJobs.createdAt)).limit(limit);

  const claimed: RoutingJobRow[] = [];
  for (const candidate of candidates) {
    const leaseToken = crypto.randomUUID();
    const [row] = await db.update(routingJobs).set({
      status: "processing",
      attempt: candidate.attempt + 1,
      leaseToken,
      leaseExpiresAt: now + ROUTING_LEASE_MS,
      updatedAt: now,
    }).where(and(
      eq(routingJobs.id, candidate.id),
      lte(routingJobs.availableAt, now),
      or(
        inArray(routingJobs.status, ["pending", "retry"]),
        and(eq(routingJobs.status, "processing"), lte(routingJobs.leaseExpiresAt, now)),
      ),
    )).returning();
    if (row) claimed.push(row);
  }
  return claimed;
}

async function processJob(job: RoutingJobRow): Promise<"completed" | "pending" | "failed"> {
  const db = getDb();
  const [event] = await db.select().from(events).where(eq(events.id, job.eventId)).limit(1);
  if (!event) {
    await completeJob(job.id, "failed", "EVENT_NOT_FOUND", "Routing event was deleted");
    return "failed";
  }
  const now = Date.now();
  const deadline = eventRoutingDeadline(event);
  if (deadline <= now) {
    await expireJob(job, event);
    return "failed";
  }

  if (event.targetSessionId) {
    try {
      const queued = await queueMessage({
        sessionId: event.targetSessionId,
        text: directMessageText(parseStoredJson(event.dataJson)),
        source: event.source,
        idempotencyKey: `event:${event.id}:direct`,
        metadata: {
          event: { id: event.id, type: event.type, source: event.source },
          automation: { trace_id: event.id, hop_count: 0 },
        },
        expiresAt: deadline,
      });
      await db.update(events).set({
        status: "routed",
        interventionId: queued.interventionId,
        updatedAt: now,
      }).where(eq(events.id, event.id));
      await completeJob(job.id, "completed");
      return "completed";
    } catch (error) {
      if (routingFailureDisposition(error) === "retry" && deadline > Date.now()) {
        await retryWholeJob(job, error);
        await db.update(events).set({ status: "routing", updatedAt: Date.now() })
          .where(eq(events.id, event.id));
        return "pending";
      }
      if (deadline <= Date.now()) {
        await expireJob(job, event);
        return "failed";
      }
      await completeJob(job.id, "failed", errorCode(error), errorMessage(error));
      await db.update(events).set({ status: "routing_failed", updatedAt: now })
        .where(eq(events.id, event.id));
      return "failed";
    }
  }

  const rules = (await db.select().from(automations).where(and(
    eq(automations.enabled, true),
    eq(automations.eventType, event.type),
    isNull(automations.sourceSessionId),
  ))).filter((rule) => automationMatchesEvent(rule, event));

  if (!rules.length) {
    await db.update(events).set({ status: "unrouted", updatedAt: now })
      .where(eq(events.id, event.id));
    await completeJob(job.id, "completed");
    return "completed";
  }

  const d1 = getD1();
  for (const rule of rules) {
    await d1.prepare(
      `INSERT OR IGNORE INTO automation_executions
        (id, routing_job_id, event_id, automation_id, status, attempt, available_at,
         target_agent_instance_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    ).bind(
      makeId("aex"),
      job.id,
      event.id,
      rule.id,
      now,
      rule.targetAgentInstanceId,
      now,
      now,
    ).run();
  }

  const executions = await db.select().from(automationExecutions)
    .where(eq(automationExecutions.routingJobId, job.id));
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  for (const execution of executions) {
    if (["completed", "coalesced", "skipped", "expired", "failed"].includes(execution.status)) {
      continue;
    }
    if (execution.availableAt > now) continue;
    const rule = ruleById.get(execution.automationId);
    if (!rule) {
      await finishExecution(execution.id, "skipped", { code: "AUTOMATION_REMOVED" });
      continue;
    }
    await processAutomationExecution(event, job, rule, execution.id, execution.attempt + 1, deadline);
  }

  const refreshed = await db.select().from(automationExecutions)
    .where(eq(automationExecutions.routingJobId, job.id));
  const pending = refreshed.filter((execution) => ["pending", "retry", "processing"].includes(execution.status));
  const successful = refreshed.filter((execution) => ["completed", "coalesced"].includes(execution.status));
  const failed = refreshed.filter((execution) => execution.status === "failed");
  if (pending.length) {
    const availableAt = Math.min(...pending.map((execution) => execution.availableAt));
    await db.update(routingJobs).set({
      status: "pending",
      availableAt,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: Date.now(),
    }).where(eq(routingJobs.id, job.id));
    await db.update(events).set({ status: "routing", updatedAt: Date.now() })
      .where(eq(events.id, event.id));
    return "pending";
  }

  const eventStatus = successful.length ? "routed" : failed.length ? "routing_failed" : "unrouted";
  await db.update(events).set({ status: eventStatus, updatedAt: Date.now() })
    .where(eq(events.id, event.id));
  await completeJob(job.id, failed.length ? "completed_with_errors" : "completed");
  return failed.length && !successful.length ? "failed" : "completed";
}

async function processAutomationExecution(
  event: EventRow,
  job: RoutingJobRow,
  rule: AutomationRow,
  executionId: string,
  attempt: number,
  eventDeadline: number,
): Promise<void> {
  const db = getDb();
  const now = Date.now();
  await db.update(automationExecutions).set({
    status: "processing",
    attempt,
    updatedAt: now,
  }).where(eq(automationExecutions.id, executionId));
  const routedEvent = eventContext(event);
  const nextHop = safeHop(routedEvent.automation?.hop_count) + 1;
  if (nextHop > rule.maxHops) {
    await finishExecution(executionId, "skipped", { code: "MAX_HOPS_EXCEEDED" });
    return;
  }

  try {
    const text = renderMessageTemplate(rule.messageTemplate, routedEvent);
    if (!text.trim()) {
      await finishExecution(executionId, "skipped", { code: "EMPTY_MESSAGE" });
      return;
    }
    let coalesceKey: string | null = null;
    if (rule.coalesceKeyTemplate && rule.coalesceTtlSeconds > 0) {
      try {
        coalesceKey = normalizeCoalesceKey(
          renderMessageTemplate(rule.coalesceKeyTemplate, routedEvent),
        );
      } catch (error) {
        if (error instanceof RangeError) {
          throw new ApiError(400, "COALESCE_KEY_TOO_LONG", error.message);
        }
        throw error;
      }
      if (coalesceKey) {
        const claim = await claimCoalesce(rule.id, coalesceKey, event.id, rule.coalesceTtlSeconds);
        const disposition = coalesceClaimDisposition(claim);
        if (disposition === "coalesced") {
          await db.update(automationExecutions).set({
            status: "coalesced",
            coalesceKey,
            interventionId: claim.interventionId,
            completedAt: Date.now(),
            updatedAt: Date.now(),
          }).where(eq(automationExecutions.id, executionId));
          return;
        }
        if (disposition === "pending") {
          throw new RoutingRetryError(
            "COALESCE_OWNER_PENDING",
            "Coalescing owner has not created its intervention yet",
          );
        }
      }
    }

    const sessionId = await resolveTargetSession(rule);
    const traceId = typeof routedEvent.automation?.trace_id === "string" &&
        routedEvent.automation.trace_id
      ? routedEvent.automation.trace_id
      : event.id;
    const expiresAt = effectiveDeliveryDeadline(
      now,
      eventDeadline,
      rule.deliveryTtlSeconds,
    );
    const queued = await queueMessage({
      sessionId,
      text,
      source: `automation:${rule.id}`,
      idempotencyKey: `automation:${rule.id}:${event.id}`,
      metadata: {
        event: { id: event.id, type: event.type, source: event.source },
        automation: {
          id: rule.id,
          trace_id: traceId,
          hop_count: nextHop,
          caused_by_intervention_id: event.interventionId,
          routing_job_id: job.id,
          automation_execution_id: executionId,
        },
      },
      expiresAt,
    });
    if (coalesceKey) {
      await db.update(routingCoalesces).set({
        interventionId: queued.interventionId,
        updatedAt: Date.now(),
      }).where(and(
        eq(routingCoalesces.automationId, rule.id),
        eq(routingCoalesces.coalesceKey, coalesceKey),
        eq(routingCoalesces.ownerEventId, event.id),
      ));
    }
    await db.update(automationExecutions).set({
      status: "completed",
      resolvedSessionId: sessionId,
      interventionId: queued.interventionId,
      coalesceKey,
      lastErrorCode: null,
      lastErrorMessage: null,
      completedAt: Date.now(),
      updatedAt: Date.now(),
    }).where(eq(automationExecutions.id, executionId));
    await db.update(automations).set({ lastTriggeredAt: Date.now(), updatedAt: Date.now() })
      .where(eq(automations.id, rule.id));
  } catch (error) {
    const retryable = routingFailureDisposition(error) === "retry";
    const expired = eventDeadline <= Date.now();
    if (retryable && !expired) {
      const availableAt = Math.min(
        eventDeadline,
        Date.now() + retryDelay(attempt),
      );
      await db.update(automationExecutions).set({
        status: "retry",
        availableAt,
        lastErrorCode: errorCode(error),
        lastErrorMessage: errorMessage(error),
        updatedAt: Date.now(),
      }).where(eq(automationExecutions.id, executionId));
    } else {
      await finishExecution(executionId, expired ? "expired" : "failed", {
        code: errorCode(error),
        message: errorMessage(error),
      });
    }
  }
}

async function resolveTargetSession(rule: AutomationRow): Promise<string> {
  if (rule.targetSessionId) return rule.targetSessionId;
  if (!rule.targetAgentInstanceId) {
    throw new ApiError(409, "AUTOMATION_TARGET_MISSING", "Automation target no longer exists");
  }
  const db = getDb();
  const now = Date.now();
  const [instance] = await db.select().from(agentInstances)
    .where(eq(agentInstances.id, rule.targetAgentInstanceId)).limit(1);
  if (!instance) {
    throw new ApiError(404, "TARGET_AGENT_INSTANCE_NOT_FOUND", "Target Agent instance was not found");
  }

  if (rule.sessionPolicy === "reuse_or_create" && instance.desiredState !== "running") {
    await db.update(agentInstances).set({
      desiredState: "running",
      runtimeState: ["stopped", "error", "offline"].includes(instance.runtimeState)
        ? "pending"
        : instance.runtimeState,
      lastError: null,
      updatedAt: now,
    }).where(eq(agentInstances.id, instance.id));
    throw new RoutingRetryError("AGENT_INSTANCE_STARTING", "Managed Agent instance is starting");
  }
  if (!instance.adapterId || instance.runtimeState !== "running") {
    throw new RoutingRetryError("AGENT_INSTANCE_NOT_READY", "Target Agent instance is not ready");
  }
  const [adapter] = await db.select().from(adapters)
    .where(eq(adapters.id, instance.adapterId)).limit(1);
  if (!adapter || adapter.leaseExpiresAt <= now) {
    throw new RoutingRetryError("ADAPTER_OFFLINE", "Target Agent adapter is offline");
  }
  const candidates = await db.select().from(sessions).where(and(
    eq(sessions.adapterId, adapter.id),
    lte(sessions.lastSeenAt, now),
  )).orderBy(desc(sessions.lastSeenAt), desc(sessions.id));
  const selected = selectAgentSession(instance, candidates, now);
  if (!selected) {
    throw new RoutingRetryError(
      rule.sessionPolicy === "reuse_or_create" ? "SESSION_CREATING" : "SESSION_NOT_AVAILABLE",
      rule.sessionPolicy === "reuse_or_create"
        ? "Managed Agent session has not registered yet"
        : "No reusable Agent session is available",
    );
  }
  return selected.id;
}

async function claimCoalesce(
  automationId: string,
  key: string,
  eventId: string,
  ttlSeconds: number,
): Promise<{ owned: boolean; interventionId: string | null }> {
  const db = getDb();
  const now = Date.now();
  const expiresAt = now + ttlSeconds * 1000;
  let [row] = await db.select().from(routingCoalesces).where(and(
    eq(routingCoalesces.automationId, automationId),
    eq(routingCoalesces.coalesceKey, key),
  )).limit(1);
  if (row?.ownerEventId === eventId) return { owned: true, interventionId: row.interventionId };
  if (row && row.expiresAt > now) return { owned: false, interventionId: row.interventionId };
  if (row) {
    const updated = await db.update(routingCoalesces).set({
      ownerEventId: eventId,
      expiresAt,
      interventionId: null,
      updatedAt: now,
    }).where(and(eq(routingCoalesces.id, row.id), lte(routingCoalesces.expiresAt, now)))
      .returning();
    if (updated.length) return { owned: true, interventionId: null };
  } else {
    try {
      [row] = await db.insert(routingCoalesces).values({
        id: makeId("rcg"),
        automationId,
        coalesceKey: key,
        ownerEventId: eventId,
        expiresAt,
        interventionId: null,
        createdAt: now,
        updatedAt: now,
      }).returning();
      return { owned: true, interventionId: null };
    } catch {
      // Another worker won the unique (automation_id, coalesce_key) claim.
    }
  }
  [row] = await db.select().from(routingCoalesces).where(and(
    eq(routingCoalesces.automationId, automationId),
    eq(routingCoalesces.coalesceKey, key),
  )).limit(1);
  return { owned: row?.ownerEventId === eventId, interventionId: row?.interventionId ?? null };
}

async function retryWholeJob(job: RoutingJobRow, error: unknown): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const [event] = await db.select({ expiresAt: events.expiresAt, createdAt: events.createdAt }).from(events)
    .where(eq(events.id, job.eventId)).limit(1);
  if (!event || eventRoutingDeadline(event) <= now) {
    await completeJob(job.id, "failed", errorCode(error), errorMessage(error));
    return;
  }
  await db.update(routingJobs).set({
    status: "retry",
    availableAt: Math.min(eventRoutingDeadline(event), now + retryDelay(job.attempt)),
    leaseToken: null,
    leaseExpiresAt: null,
    lastErrorCode: errorCode(error),
    lastErrorMessage: errorMessage(error),
    updatedAt: now,
  }).where(eq(routingJobs.id, job.id));
}

async function expireJob(job: RoutingJobRow, event: EventRow): Promise<void> {
  const db = getDb();
  const now = Date.now();
  await db.update(automationExecutions).set({
    status: "expired",
    completedAt: now,
    updatedAt: now,
  }).where(and(
    eq(automationExecutions.routingJobId, job.id),
    inArray(automationExecutions.status, ["pending", "retry", "processing"]),
  ));
  await db.update(events).set({ status: "expired", updatedAt: now })
    .where(eq(events.id, event.id));
  await completeJob(job.id, "expired", "ROUTING_DEADLINE_EXCEEDED", "Event routing deadline passed");
}

async function finishExecution(
  id: string,
  status: string,
  error: { code: string; message?: string },
): Promise<void> {
  const now = Date.now();
  await getDb().update(automationExecutions).set({
    status,
    lastErrorCode: error.code,
    lastErrorMessage: error.message ?? null,
    completedAt: now,
    updatedAt: now,
  }).where(eq(automationExecutions.id, id));
}

async function completeJob(
  id: string,
  status: string,
  errorCodeValue: string | null = null,
  errorMessageValue: string | null = null,
): Promise<void> {
  const now = Date.now();
  await getDb().update(routingJobs).set({
    status,
    leaseToken: null,
    leaseExpiresAt: null,
    lastErrorCode: errorCodeValue,
    lastErrorMessage: errorMessageValue,
    completedAt: now,
    updatedAt: now,
  }).where(eq(routingJobs.id, id));
}

function eventContext(event: EventRow): RoutedEvent {
  const extensions = objectValue(parseStoredJson(event.extensionsJson));
  return {
    id: event.id,
    type: event.type,
    source: event.source,
    sourceSessionId: null,
    data: parseStoredJson(event.dataJson),
    occurredAt: event.occurredAt,
    interventionId: event.interventionId,
    automation: objectValue(extensions?.automation),
  };
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safeHop(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Math.min(Number(value), 1_000) : 0;
}

function retryDelay(attempt: number): number {
  return Math.min(500 * (2 ** Math.min(Math.max(0, attempt - 1), 6)), 30_000);
}

function errorCode(error: unknown): string {
  if (error instanceof RoutingRetryError || error instanceof ApiError) return error.code;
  return "ROUTING_ERROR";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 2_000) : "Unknown routing error";
}
