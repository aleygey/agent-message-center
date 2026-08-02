#!/usr/bin/env node

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ScheduleConnector } from "./scheduler.mjs";

export { ScheduleConnector, validateConfig } from "./scheduler.mjs";

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const connector = new ScheduleConnector({
    centerUrl: options.centerUrl || process.env.AGENT_MSG_CENTER_URL || "http://127.0.0.1:3000",
    apiKey: options.apiKey || process.env.AGENT_MSG_CENTER_API_KEY || "",
    configPath: options.configPath || process.env.SCHEDULE_CONFIG ||
      path.join(os.homedir(), ".agent-message-center", "schedules.json"),
    statePath: options.statePath || process.env.SCHEDULE_STATE,
  });
  if (options.once) {
    await connector.initialize();
    const results = await connector.runDue();
    process.stdout.write(`${JSON.stringify({ runs: results }, null, 2)}\n`);
    return;
  }
  await connector.start();
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await connector.stop();
}

function parseArgs(values) {
  const options = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--config") options.configPath = required(values, ++index, value);
    else if (value === "--state") options.statePath = required(values, ++index, value);
    else if (value === "--center") options.centerUrl = required(values, ++index, value);
    else if (value === "--token") options.apiKey = required(values, ++index, value);
    else if (value === "--once") options.once = true;
    else throw new Error(`Unknown option: ${value}`);
  }
  return options;
}

function required(values, index, option) {
  const value = values[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`[schedule-connector] ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
