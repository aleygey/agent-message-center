#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import path from "node:path";
import { runClaudeCodeAdapter } from "./index.mjs";

export * from "./index.mjs";

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runClaudeCodeAdapter().catch((error) => {
    process.stderr.write(`[claude-code-adapter] fatal: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
