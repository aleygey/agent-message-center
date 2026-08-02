#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import path from "node:path";
import { MessageCenterClient } from "../../runtime/adapter-client.mjs";
import { OpenCodeAdapter } from "./adapter.mjs";
import { loadOpenCodeAdapterConfig } from "./config.mjs";
import { OpenCodeClient } from "./opencode-client.mjs";
import { ManagedOpenCodeProcess } from "./process-supervisor.mjs";
import { AtomicJsonLedger } from "./state-store.mjs";

export async function createOpenCodeAdapterRuntime({
  config = loadOpenCodeAdapterConfig(),
  fetchImpl = globalThis.fetch,
  spawnImpl,
  managedPrefixArgs = [],
  logger = console,
} = {}) {
  const ledger = new AtomicJsonLedger(config.statePath);
  await ledger.load();

  let processManager = null;
  let connection;
  if (config.mode === "managed") {
    processManager = new ManagedOpenCodeProcess({
      binary: config.opencodeBinary,
      prefixArgs: managedPrefixArgs,
      hostname: config.opencodeHostname,
      port: config.opencodePort,
      cwd: config.workspace,
      username: config.opencodeUsername,
      password: config.opencodePassword,
      spawnImpl,
      fetchImpl,
      logger,
    });
    connection = await processManager.start();
  } else {
    connection = {
      baseUrl: config.opencodeUrl,
      username: config.opencodeUsername,
      password: config.opencodePassword,
    };
  }

  const opencode = new OpenCodeClient({ ...connection, fetchImpl });
  const messageCenter = new MessageCenterClient({
    baseUrl: config.messageCenterUrl,
    apiKey: config.messageCenterApiKey,
    fetchImpl,
  });
  return new OpenCodeAdapter({
    messageCenter,
    opencode,
    ledger,
    config,
    processManager,
    logger,
  });
}

export async function runOpenCodeAdapter(options = {}) {
  const logger = options.logger ?? console;
  const adapter = await createOpenCodeAdapterRuntime({ ...options, logger });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await adapter.stop();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const state = await adapter.start();
    logger.info?.(
      `[opencode-adapter] online as ${state.adapterId} with ${Object.keys(state.sessions).length} session(s)`,
    );
    await new Promise((resolve) => {
      const poll = setInterval(() => {
        if (stopping) {
          clearInterval(poll);
          resolve();
        }
      }, 100);
      poll.unref?.();
      process.once("beforeExit", resolve);
    });
  } finally {
    await stop();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runOpenCodeAdapter({ logger: console }).catch((error) => {
    console.error(`[opencode-adapter] fatal: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

export { OpenCodeAdapter } from "./adapter.mjs";
export { loadOpenCodeAdapterConfig } from "./config.mjs";
export { OpenCodeClient } from "./opencode-client.mjs";
export { ManagedOpenCodeProcess } from "./process-supervisor.mjs";
export { AtomicJsonLedger } from "./state-store.mjs";
