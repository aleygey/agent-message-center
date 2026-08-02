#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { CodexMessageCenterAdapter } from "./adapter.mjs";
import { CodexAppServerClient } from "./app-server-client.mjs";
import { loadCodexAdapterConfig } from "./config.mjs";

export { CodexMessageCenterAdapter } from "./adapter.mjs";
export {
  CodexAppServerClient,
  CodexAppServerRpcError,
  parseCodexNativeVersion,
} from "./app-server-client.mjs";
export { CODEX_APP_BINARY, detectCodexBinary, loadCodexAdapterConfig } from "./config.mjs";
export { CodexStateStore, createInitialCodexState } from "./state-store.mjs";

export async function runCodexAdapter({ env = process.env, cwd = process.cwd(), logger = console } = {}) {
  const config = loadCodexAdapterConfig(env, cwd);
  const appServer = new CodexAppServerClient({
    binary: config.codexBinary,
    cwd: config.workspace,
    requestTimeoutMs: config.requestTimeoutMs,
    logger,
  });
  const adapter = new CodexMessageCenterAdapter({ config, appServer, logger });
  if (process.argv.includes("--once") || env.RUN_ONCE === "1") {
    try {
      await adapter.runOnce();
    } finally {
      await adapter.stop();
    }
    return adapter;
  }

  await adapter.start();
  const managed = [...adapter.managedThreadIds].map((threadId) => {
    const session = adapter.sessionsByThread.get(threadId);
    return { thread_id: threadId, session_id: session?.sessionId || null };
  });
  logger.info?.(`[codex-adapter] ready ${JSON.stringify({
    adapter_id: adapter.adapterId,
    managed_sessions: managed,
  })}`);

  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await adapter.stop();
  return adapter;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  runCodexAdapter().catch((error) => {
    process.stderr.write(`[codex-adapter] fatal: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
