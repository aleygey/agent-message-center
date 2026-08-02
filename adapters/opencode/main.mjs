#!/usr/bin/env node

import { runOpenCodeAdapter } from "./index.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export * from "./index.mjs";

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runOpenCodeAdapter({ logger: console }).catch((error) => {
    console.error(`[opencode-adapter] fatal: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}
