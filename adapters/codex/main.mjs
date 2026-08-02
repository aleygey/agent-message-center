#!/usr/bin/env node

import { runCodexAdapter } from "./index.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export * from "./index.mjs";

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCodexAdapter().catch((error) => {
    process.stderr.write(`[codex-adapter] fatal: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
