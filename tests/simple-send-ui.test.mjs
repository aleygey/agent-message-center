import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("simple send endpoint delegates to the canonical intervention writer", async () => {
  const route = await source("app/api/v1/send/route.ts");

  assert.match(route, /POST as createIntervention/u);
  assert.match(route, /requiredString\(body, "session_id"/u);
  assert.match(route, /requiredString\(body, "text"/u);
  assert.match(route, /mode: "enqueue_next"/u);
  assert.match(route, /expect: "applied"/u);
  assert.match(route, /content: \{ type: "text", text \}/u);
  assert.match(route, /SESSION_NOT_CONTROLLABLE/u);
  assert.match(route, /65,536 UTF-8 bytes/u);
  assert.match(route, /message:/u);
  assert.match(route, /intervention:/u);
  assert.match(route, /delivery:/u);
});

test("the console keeps the common workflow focused and advanced controls in drawers", async () => {
  const [consoleSource, styles] = await Promise.all([
    source("app/components/message-center-console.tsx"),
    source("app/globals.css"),
  ]);

  assert.match(consoleSource, /useState<View>\("overview"\)/u);
  assert.match(consoleSource, /label: "Agent"/u);
  assert.match(consoleSource, /label: "消息"/u);
  assert.match(consoleSource, /label: "事件"/u);
  assert.match(consoleSource, /api\("\/api\/v1\/send"/u);
  assert.match(consoleSource, /includes\("intervention\.enqueue_next"\)/u);
  assert.doesNotMatch(consoleSource, /发送心跳/u);
  assert.match(consoleSource, /发送到/u);
  assert.match(consoleSource, /任务内容/u);
  assert.match(consoleSource, /function AgentForm/u);
  assert.match(consoleSource, /data\.runners\.filter\(\(runner\) => runner\.status === "online"\)/u);
  assert.match(consoleSource, /function RunnerHelp/u);
  assert.match(consoleSource, /function AutomationForm/u);
  assert.match(consoleSource, /function EventForm/u);
  assert.match(consoleSource, /<details className="advanced-box">/u);
  assert.doesNotMatch(consoleSource, /Protocol Lab|Expected Run ID|Payload JSON/u);

  assert.match(styles, /\.message-layout/u);
  assert.match(styles, /\.drawer/u);
  assert.match(styles, /\.metric-grid/u);
  assert.match(styles, /--blue:\s*#2563eb/u);
});
