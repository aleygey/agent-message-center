#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import path from "node:path";
import { ClaudeCodeMessageCenterAdapter } from "./adapter.mjs";
import { ClaudeCodeCliRunner } from "./cli-runner.mjs";
import { loadClaudeCodeAdapterConfig } from "./config.mjs";

export { ClaudeCodeMessageCenterAdapter, CLAUDE_CODE_CAPABILITIES } from "./adapter.mjs";
export { ClaudeCodeCliRunner, ClaudeCodeCliError, claudeContentBlocks } from "./cli-runner.mjs";
export { loadClaudeCodeAdapterConfig } from "./config.mjs";
export { ClaudeStateStore, createInitialClaudeState } from "./state-store.mjs";

export async function runClaudeCodeAdapter({
  env = process.env,
  cwd = process.cwd(),
  logger = console,
} = {}) {
  const config = loadClaudeCodeAdapterConfig(env, cwd);
  const executor = new ClaudeCodeCliRunner({
    binary: config.claudeBinary,
    cwd: config.workspace,
    model: config.model,
    permissionMode: config.permissionMode,
    maxTurns: config.maxTurns,
    logger,
  });
  const adapter = new ClaudeCodeMessageCenterAdapter({ config, executor, logger });
  if (process.argv.includes("--once") || env.RUN_ONCE === "1") {
    try {
      await adapter.runOnce();
    } finally {
      await adapter.stop();
    }
    return adapter;
  }
  await adapter.start();
  logger.info?.(`[claude-code-adapter] ready ${JSON.stringify({
    adapter_id: adapter.adapterId,
    session_id: adapter.sessionId,
  })}`);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await adapter.stop();
  return adapter;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runClaudeCodeAdapter().catch((error) => {
    process.stderr.write(`[claude-code-adapter] fatal: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
