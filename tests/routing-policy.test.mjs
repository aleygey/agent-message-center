import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  automationExecutionKey,
  automationMatchesEvent,
  coalesceClaimDisposition,
  effectiveDeliveryDeadline,
  eventRoutingDeadline,
  normalizeCoalesceKey,
  routingFailureDisposition,
  selectAgentSession,
} from "../lib/routing-policy.mjs";

const root = new URL("../", import.meta.url);

test("generic Automation matcher combines type and optional source/subject prefixes", () => {
  const rule = {
    eventType: "com.example.monitor.incident.detected.v1",
    sourcePrefix: "device://station-a/",
    subjectPrefix: "monitors/",
  };
  assert.equal(automationMatchesEvent(rule, {
    type: rule.eventType,
    source: "device://station-a/slot-1",
    subject: "monitors/mon-1/incidents/inc-1",
  }), true);
  assert.equal(automationMatchesEvent(rule, {
    type: rule.eventType,
    source: "device://station-b/slot-1",
    subject: "monitors/mon-1/incidents/inc-1",
  }), false);
  assert.equal(automationMatchesEvent(rule, {
    type: "build.completed",
    source: "device://station-a/slot-1",
    subject: "monitors/mon-1/incidents/inc-1",
  }), false);
});

test("AgentInstance resolution uses live controllable ownership metadata deterministically", () => {
  const now = 10_000;
  const base = {
    state: "idle",
    workspace: "/work/project",
    leaseExpiresAt: now + 1_000,
    capabilitiesJson: JSON.stringify(["intervention.enqueue_next"]),
  };
  const selected = selectAgentSession(
    { workspace: "/work/project" },
    [
      { ...base, id: "ses_discovered", lastSeenAt: 9_900, metadataJson: "{}" },
      { ...base, id: "ses_managed", lastSeenAt: 9_000, metadataJson: JSON.stringify({ control: "adapter_managed" }) },
      { ...base, id: "ses_expired", lastSeenAt: 10_000, leaseExpiresAt: now, metadataJson: JSON.stringify({ control: "adapter_managed" }) },
    ],
    now,
  );
  assert.equal(selected?.id, "ses_managed");
  assert.equal(selectAgentSession(
    { workspace: "/work/project" },
    [{ ...base, id: "ses_read_only", lastSeenAt: 9_900, capabilitiesJson: "[]", metadataJson: "{}" }],
    now,
  ), null);
});

test("routing deadline, per-rule idempotency and coalesce normalization are stable", () => {
  assert.equal(effectiveDeliveryDeadline(1_000, 7_000, 30), 7_000);
  assert.equal(effectiveDeliveryDeadline(1_000, null, 30), 31_000);
  assert.equal(eventRoutingDeadline({ expiresAt: 7_000, createdAt: 1_000 }), 7_000);
  assert.equal(eventRoutingDeadline({ expiresAt: null, createdAt: 1_000 }), 86_401_000);
  assert.equal(automationExecutionKey("aut_1", "evt_1"), "aut_1:evt_1");
  assert.equal(normalizeCoalesceKey("  incident-1  "), "incident-1");
  assert.equal(normalizeCoalesceKey("   "), null);
  assert.throws(() => normalizeCoalesceKey("12345", 4), RangeError);
});

test("coalescing waits for an owner intervention instead of discarding a duplicate", () => {
  assert.equal(coalesceClaimDisposition({ owned: true, interventionId: null }), "owned");
  assert.equal(coalesceClaimDisposition({ owned: false, interventionId: null }), "pending");
  assert.equal(coalesceClaimDisposition({ owned: false, interventionId: "int_owner" }), "coalesced");
});

test("routing retries infrastructure failures but stops on deterministic client errors", () => {
  assert.equal(routingFailureDisposition({ status: 400 }), "permanent");
  assert.equal(routingFailureDisposition({ status: 404 }), "permanent");
  assert.equal(routingFailureDisposition({ status: 499 }), "permanent");
  assert.equal(routingFailureDisposition({ status: 500 }), "retry");
  assert.equal(routingFailureDisposition(new Error("temporary D1 failure")), "retry");
  assert.equal(routingFailureDisposition({ code: "AGENT_INSTANCE_STARTING" }), "retry");
});

test("external Event persistence and trace contract include durable routing state", async () => {
  const [eventRoute, worker, traceRoute, migration] = await Promise.all([
    readFile(new URL("app/api/v1/events/route.ts", root), "utf8"),
    readFile(new URL("lib/routing-worker.ts", root), "utf8"),
    readFile(new URL("app/api/v1/events/[id]/trace/route.ts", root), "utf8"),
    readFile(new URL("drizzle/0003_omniscient_white_tiger.sql", root), "utf8"),
  ]);
  assert.match(eventRoute, /d1\.batch\(\[/u);
  assert.match(eventRoute, /INSERT INTO routing_jobs/u);
  assert.match(eventRoute, /deadlineSpecified = deadlineFields\.length > 0/u);
  assert.match(worker, /AGENT_INSTANCE_STARTING/u);
  assert.match(worker, /COALESCE_OWNER_PENDING/u);
  assert.match(worker, /routingFailureDisposition\(error\) === "retry"/u);
  assert.doesNotMatch(worker, /MAX_ROUTING_ATTEMPTS/u);
  assert.match(worker, /automation_executions/u);
  assert.match(worker, /routingCoalesces/u);
  for (const stage of ["routing_job", "automation_executions", "interventions", "deliveries", "sessions", "outcomes"]) {
    assert.match(traceRoute, new RegExp(stage, "u"));
  }
  assert.match(migration, /SELECT "id", "name"[\s\S]*NULL, NULL, "target_session_id", NULL, 'reuse_only'/u);
});
