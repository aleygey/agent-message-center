import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("documents only the implemented protocol and platform mappings", async () => {
  const [readme, protocol] = await Promise.all([
    source("README.md"),
    source("docs/protocol.md"),
  ]);

  for (const concept of ["Runner", "AgentInstance", "Event", "Observation", "Intervention", "Delivery", "Outcome", "Automation"]) {
    assert.match(readme, new RegExp(concept, "u"));
    assert.match(protocol, new RegExp(concept, "u"));
  }

  assert.match(protocol, /状态：已实现/u);
  assert.match(protocol, /Adapter Contract 1\.0/u);
  assert.match(protocol, /`POST \/api\/v1\/send`/u);
  assert.match(protocol, /`enqueue_next`/u);
  assert.match(protocol, /`steer_current`/u);
  assert.match(protocol, /expected_run_id/u);
  assert.match(protocol, /at-least-once/u);
  assert.match(protocol, /65,536 bytes/u);
  assert.match(protocol, /OpenCode/u);
  assert.match(protocol, /Codex App Server/u);
  assert.match(protocol, /Claude Code/u);
  assert.match(protocol, /CloudEvents/u);
  assert.match(protocol, /Plugin Contract/u);
  assert.match(readme, /bun run center --opencode/u);
  assert.match(readme, /bun run center --codex/u);
  assert.match(readme, /bun run center --claude/u);
  assert.match(readme, /bun run start:local/u);
  assert.match(readme, /amc-runner pair/u);
  assert.match(readme, /bun run mcp/u);
  assert.doesNotMatch(readme, /状态：`draft`/u);
  assert.doesNotMatch(protocol, /状态：`draft`/u);
});

test("README API inventory matches route modules", async () => {
  const readme = await source("README.md");
  const routes = [
    ["GET/POST", "/api/v1/adapters", "app/api/v1/adapters/route.ts"],
    ["GET", "/api/v1/adapters/:id", "app/api/v1/adapters/[id]/route.ts"],
    ["POST", "/api/v1/adapters/:id/heartbeat", "app/api/v1/adapters/[id]/heartbeat/route.ts"],
    ["GET", "/api/v1/adapters/:id/deliveries", "app/api/v1/adapters/[id]/deliveries/route.ts"],
    ["GET/POST", "/api/v1/sessions", "app/api/v1/sessions/route.ts"],
    ["GET", "/api/v1/sessions/:id", "app/api/v1/sessions/[id]/route.ts"],
    ["POST", "/api/v1/send", "app/api/v1/send/route.ts"],
    ["GET/POST", "/api/v1/interventions", "app/api/v1/interventions/route.ts"],
    ["GET", "/api/v1/interventions/:id", "app/api/v1/interventions/[id]/route.ts"],
    ["POST", "/api/v1/deliveries/:id/ack", "app/api/v1/deliveries/[id]/ack/route.ts"],
    ["GET/POST", "/api/v1/observations", "app/api/v1/observations/route.ts"],
    ["GET/POST", "/api/v1/outcomes", "app/api/v1/outcomes/route.ts"],
    ["GET", "/api/v1/activity", "app/api/v1/activity/route.ts"],
    ["GET/POST", "/api/v1/runners", "app/api/v1/runners/route.ts"],
    ["GET", "/api/v1/runners/:id", "app/api/v1/runners/[id]/route.ts"],
    ["POST", "/api/v1/runners/:id/heartbeat", "app/api/v1/runners/[id]/heartbeat/route.ts"],
    ["GET", "/api/v1/runners/:id/assignments", "app/api/v1/runners/[id]/assignments/route.ts"],
    ["GET/POST", "/api/v1/agent-instances", "app/api/v1/agent-instances/route.ts"],
    ["GET/PATCH/DELETE", "/api/v1/agent-instances/:id", "app/api/v1/agent-instances/[id]/route.ts"],
    ["POST", "/api/v1/agent-instances/:id/status", "app/api/v1/agent-instances/[id]/status/route.ts"],
    ["GET/POST", "/api/v1/events", "app/api/v1/events/route.ts"],
    ["GET", "/api/v1/events/stream", "app/api/v1/events/stream/route.ts"],
    ["GET", "/api/v1/events/:id/trace", "app/api/v1/events/[id]/trace/route.ts"],
    ["GET/POST", "/api/v1/automations", "app/api/v1/automations/route.ts"],
    ["GET/PATCH/DELETE", "/api/v1/automations/:id", "app/api/v1/automations/[id]/route.ts"],
    ["POST", "/api/v1/routing-jobs/process", "app/api/v1/routing-jobs/process/route.ts"],
    ["GET", "/api/v1/plugins", "app/api/v1/plugins/route.ts"],
    ["GET", "/api/v1/health", "app/api/v1/health/route.ts"],
  ];

  for (const [methods, publicPath, file] of routes) {
    assert.match(readme, new RegExp(publicPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    const route = await source(file);
    for (const method of methods.split("/")) {
      assert.match(route, new RegExp(`export async function ${method}\\b`, "u"));
    }
  }
});

test("implementation and docs share protocol constants", async () => {
  const [schema, contract, protocol] = await Promise.all([
    source("db/schema.ts"),
    source("lib/message-center.ts"),
    source("docs/protocol.md"),
  ]);

  for (const table of [
    "adapters",
    "sessions",
    "interventions",
    "deliveries",
    "observations",
    "outcomes",
    "events",
    "runners",
    "agentInstances",
    "automations",
    "routingJobs",
    "automationExecutions",
    "routingCoalesces",
  ]) {
    assert.match(schema, new RegExp(`export const ${table} = sqliteTable`, "u"));
  }

  assert.match(contract, /ADAPTER_CONTRACT_VERSION = "1\.0"/u);
  assert.match(contract, /INTERVENTION_MODES = \["enqueue_next", "steer_current"\]/u);
  assert.match(contract, /AUTOMATION_SESSION_POLICIES = \["reuse_only", "reuse_or_create"\]/u);
  assert.match(protocol, /target_agent_instance_id/u);
  assert.match(protocol, /source_prefix/u);
  assert.match(protocol, /expiresat/u);
  assert.match(protocol, /AutomationExecution/u);
  for (const status of [
    "applied_to_current_run",
    "scheduled_for_next_turn",
    "not_applied",
    "unsupported",
    "stale_run",
    "expired",
    "unknown",
  ]) {
    assert.match(contract, new RegExp(`"${status}"`, "u"));
    assert.match(protocol, new RegExp(`\`${status}\``, "u"));
  }
});

test("real adapter entrypoints are present and syntactically valid", async () => {
  for (const path of ["adapters/opencode/main.mjs", "adapters/codex/main.mjs", "adapters/claude-code/main.mjs", "connectors/mcp/server.mjs", "connectors/schedule/main.mjs"]) {
    const file = new URL(path, root);
    const loaded = await import(file.href);
    assert.ok(loaded, `${path} should import without starting its runtime`);
  }
});

test("adapter example is valid JavaScript and exercises the full flow", async () => {
  const exampleUrl = new URL("examples/adapter-client.mjs", root);
  const example = await readFile(exampleUrl, "utf8");
  await import(exampleUrl.href);
  for (const path of [
    "/api/v1/adapters",
    "/api/v1/sessions",
    "/heartbeat",
    "/deliveries",
    "/ack",
    "/api/v1/observations",
    "/api/v1/outcomes",
  ]) {
    assert.match(example, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }
  assert.match(example, /process\.env\.BASE_URL/u);
  assert.match(example, /process\.env\.API_KEY/u);
  assert.match(example, /lease_token/u);
  assert.match(example, /idempotency_key/u);
  assert.match(example, /run\.started/u);
  assert.match(example, /assistant\.message\.completed/u);
});
