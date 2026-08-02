#!/usr/bin/env node

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { AgentMessageRunner } from "./runner-daemon.mjs";

const DEFAULT_CONFIG = path.join(os.homedir(), ".agent-message-center", "runner.json");

export function parseRunnerArgs(argv) {
  const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "start";
  const values = command === "start" ? (argv[0] === "start" ? argv.slice(1) : argv) : argv.slice(1);
  const options = { command, configPath: DEFAULT_CONFIG, once: false };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--center" || value === "--center-url") options.centerUrl = required(values, ++index, value);
    else if (value === "--token" || value === "--api-key") options.apiKey = required(values, ++index, value);
    else if (value === "--name") options.name = required(values, ++index, value);
    else if (value === "--state-dir") options.stateDir = path.resolve(required(values, ++index, value));
    else if (value === "--config") options.configPath = path.resolve(required(values, ++index, value));
    else if (value === "--once") options.once = true;
    else if (value === "--help" || value === "-h") options.help = true;
    else throw new Error(`Unknown option: ${value}`);
  }
  return options;
}

async function main() {
  const options = parseRunnerArgs(process.argv.slice(2));
  if (options.help) return printHelp();
  if (options.command === "pair") return pair(options);
  if (options.command === "service-unit") return printServiceUnit(options.configPath);
  if (options.command !== "start") throw new Error(`Unknown command: ${options.command}`);
  const stored = await readConfig(options.configPath);
  const centerUrl = options.centerUrl || process.env.AGENT_MSG_CENTER_URL || stored.center_url || "http://127.0.0.1:3000";
  const apiKey = options.apiKey || process.env.AGENT_MSG_CENTER_API_KEY || stored.api_key || "";
  const stateDir = options.stateDir || process.env.AGENT_MSG_CENTER_RUNNER_STATE ||
    stored.state_dir || path.join(path.dirname(options.configPath), "runner");
  const runner = new AgentMessageRunner({
    centerUrl,
    apiKey,
    stateDir,
    name: options.name || stored.name || os.hostname(),
  });
  const stop = async () => {
    await runner.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (options.once) {
    await runner.runOnce();
    await runner.stop();
    return;
  }
  await runner.start();
  await new Promise(() => {});
}

async function pair(options) {
  if (!options.centerUrl) throw new Error("pair requires --center <url>");
  await mkdir(path.dirname(options.configPath), { recursive: true });
  await writeFile(options.configPath, `${JSON.stringify({
    center_url: options.centerUrl.replace(/\/+$/u, ""),
    api_key: options.apiKey || "",
    name: options.name || os.hostname(),
    state_dir: options.stateDir || path.join(path.dirname(options.configPath), "runner"),
  }, null, 2)}\n`, { mode: 0o600 });
  await chmod(options.configPath, 0o600);
  process.stdout.write(`Runner paired. Start it with:\n  amc-runner start --config ${options.configPath}\n`);
}

async function readConfig(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

function printServiceUnit(configPath) {
  const executable = process.argv[1];
  process.stdout.write(`[Unit]\nDescription=Agent Message Center Runner\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${systemdQuote(process.execPath)} ${systemdQuote(executable)} start --config ${systemdQuote(configPath)}\nRestart=on-failure\nRestartSec=3\n\n[Install]\nWantedBy=multi-user.target\n`);
}

function systemdQuote(value) {
  return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function printHelp() {
  process.stdout.write(`Agent Message Center Runner\n\nCommands:\n  start          connect to the center and manage Agent Plugins\n  pair           save center URL and token\n  service-unit   print a systemd service unit\n\nOptions:\n  --center <url>\n  --token <token>\n  --name <name>\n  --state-dir <path>\n  --config <path>\n  --once\n`);
}

function required(values, index, option) {
  const value = values[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`[runner] ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
