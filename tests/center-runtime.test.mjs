import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseCenterArgs } from "../runtime/center.mjs";

const root = new URL("../", import.meta.url);

test("local runner exposes one-command managed startup", async () => {
  const defaults = parseCenterArgs([]);
  assert.equal(defaults.runner, true);
  assert.equal(defaults.workspace, null);

  const center = new URL("runtime/center.mjs", root);
  const centerPath = fileURLToPath(center);
  const result = spawnSync(process.execPath, [centerPath, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /--opencode/u);
  assert.match(result.stdout, /--codex/u);
  assert.match(result.stdout, /--claude/u);
  assert.match(result.stdout, /--runner/u);
  assert.match(result.stdout, /--workspace/u);
  assert.match(result.stdout, /--no-web/u);
  assert.match(result.stdout, /--listen/u);
  assert.match(result.stdout, /--port/u);

  const missingWorkspace = spawnSync(process.execPath, [centerPath, "--opencode", "--no-web"], {
    encoding: "utf8",
  });
  assert.notEqual(missingWorkspace.status, 0);
  assert.match(missingWorkspace.stderr, /--workspace <agent-project> is required/u);

  const source = await readFile(center, "utf8");
  assert.match(source, /--hostname/u);
  assert.match(source, /--strictPort/u);
  assert.match(source, /waitForAdapters/u);
  assert.match(source, /controllable session/u);
});

test("package scripts expose adapters and the MCP connector", async () => {
  const packageJson = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  assert.equal(packageJson.version, "0.3.0");
  assert.equal(packageJson.scripts.center, "node runtime/center.mjs");
  assert.equal(packageJson.scripts["adapter:opencode"], "node adapters/opencode/main.mjs");
  assert.equal(packageJson.scripts["adapter:codex"], "node adapters/codex/main.mjs");
  assert.equal(packageJson.scripts["adapter:claude"], "node adapters/claude-code/main.mjs");
  assert.equal(packageJson.scripts.runner, "node runtime/runner.mjs");
  assert.equal(packageJson.scripts["start:local"], "node runtime/center.mjs --runner");
  assert.equal(packageJson.scripts.mcp, "node connectors/mcp/server.mjs");
});
