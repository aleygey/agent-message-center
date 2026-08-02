#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCenter, stopCenter } from "./center.mjs";

export async function runDesktop(argv = process.argv.slice(2)) {
  const options = parseDesktopArgs(argv);
  const centerUrl = `http://127.0.0.1:${options.port}`;
  const centerArgs = [
    "--runner",
    "--center-url",
    centerUrl,
    "--listen",
    options.listen,
    "--port",
    String(options.port),
  ];
  const center = runCenter(centerArgs);
  await waitForCenter(centerUrl);
  if (!options.noOpen) openBrowser(centerUrl);
  process.stderr.write(`[desktop] Agent Message Center is ready at ${centerUrl}\n`);
  return center;
}

function parseDesktopArgs(argv) {
  const options = { listen: "127.0.0.1", port: 3000, noOpen: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--listen") options.listen = required(argv, ++index, value);
    else if (value === "--port") {
      const port = Number(required(argv, ++index, value));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port is invalid");
      options.port = port;
    } else if (value === "--no-open") options.noOpen = true;
    else throw new Error(`Unknown option: ${value}`);
  }
  return options;
}

async function waitForCenter(centerUrl, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${centerUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (response.ok) return;
    } catch {
      // The local service is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Agent Message Center did not start within ${timeoutMs / 1_000}s`);
}

function openBrowser(url) {
  const command = process.platform === "win32"
    ? ["cmd.exe", ["/d", "/s", "/c", "start", "", url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : ["xdg-open", [url]];
  const child = spawn(command[0], command[1], { detached: true, stdio: "ignore" });
  child.unref();
}

function required(values, index, option) {
  const value = values[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.once("SIGINT", () => stopCenter(0));
  process.once("SIGTERM", () => stopCenter(0));
  runDesktop().catch((error) => {
    process.stderr.write(`[desktop] ${error?.stack || error}\n`);
    stopCenter(1);
  });
}
