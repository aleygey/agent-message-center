import assert from "node:assert/strict";
import test from "node:test";
import {
  AdapterPluginRuntime,
  ConnectorPluginRuntime,
  PLUGIN_CONTRACT_VERSION,
  defineAdapter,
  defineConnector,
  makeIdempotencyKey,
  validatePluginManifest,
} from "../packages/plugin-sdk/index.mjs";
import { loadPluginRegistry } from "../runtime/plugin-registry.mjs";

test("the built-in registry loads every official adapter and connector", async () => {
  const registry = await loadPluginRegistry();
  assert.deepEqual(
    registry.list().map((plugin) => plugin.id).sort(),
    [
      "official.claude-code",
      "official.codex",
      "official.http",
      "official.mcp",
      "official.opencode",
      "official.schedule",
    ],
  );
  for (const platform of ["opencode", "codex", "claude-code"]) {
    const plugin = registry.adapterForPlatform(platform);
    assert.equal(plugin?.type, "adapter");
    assert.equal(plugin?.contract_version, PLUGIN_CONTRACT_VERSION);
    assert.match(plugin?.resolvedEntry || "", /adapters/u);
  }
});

test("connector runtime publishes the canonical event envelope", async () => {
  let captured;
  const runtime = new ConnectorPluginRuntime({
    centerUrl: "http://center.test",
    apiKey: "secret",
    fetchImpl: async (url, init) => {
      captured = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ data: { accepted: true } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const result = await runtime.publishEvent({
    id: "mail-123",
    source: "mailbox://support",
    type: "email.received",
    subject: "thread/456",
    data: { text: "review this message" },
    targetSessionId: "ses_01",
    idempotencyKey: "mail:123",
  });
  assert.deepEqual(result, { accepted: true });
  assert.equal(captured.url, "http://center.test/api/v1/events");
  assert.equal(captured.init.headers.authorization, "Bearer secret");
  assert.deepEqual(captured.body.target, { type: "session", session_id: "ses_01" });
  assert.equal(captured.body.specversion, "1.0");
  assert.equal(captured.body.idempotency_key, "mail:123");
});

test("plugin helpers validate hooks, manifests and deterministic idempotency keys", () => {
  const adapter = defineAdapter({ start() {}, stop() {} });
  const connector = defineConnector({ receive() {} });
  assert.equal(adapter.type, "adapter");
  assert.equal(connector.type, "connector");
  assert.throws(() => defineAdapter({ start() {} }), /stop hook/u);
  assert.throws(() => defineConnector({}), /receive or start hook/u);

  const manifest = validatePluginManifest({
    id: "example.mail",
    name: "Example Mail",
    type: "connector",
    version: "1.0.0",
    contract_version: "1.0",
    entry: "./main.mjs",
    capabilities: ["event.publish"],
  });
  assert.equal(manifest.id, "example.mail");
  assert.throws(() => validatePluginManifest({ ...manifest, type: "workflow" }), /type must be/u);

  const first = makeIdempotencyKey("mail", "account-1", "message-123");
  assert.equal(first, makeIdempotencyKey("mail", "account-1", "message-123"));
  assert.notEqual(first, makeIdempotencyKey("mail", "account-1", "message-124"));
  assert.match(first, /^mail:[a-f0-9]{40}$/u);

  const runtime = new AdapterPluginRuntime({ centerUrl: "http://center.test" });
  const timer = runtime.every(60_000, () => undefined);
  assert.equal(timer.hasRef(), true);
  runtime.stop();
});
