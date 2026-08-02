#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseCenterArgs(argv) {
  const options = {
    centerUrl: process.env.AGENT_MSG_CENTER_URL || process.env.BASE_URL || "http://127.0.0.1:3000",
    startWeb: true,
    opencode: false,
    codex: false,
    claude: false,
    runner: false,
    listenHost: process.env.AGENT_MSG_CENTER_LISTEN_HOST || "127.0.0.1",
    listenPort: null,
    workspace: process.env.AGENT_WORKSPACE || process.env.WORKSPACE || null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--opencode") options.opencode = true;
    else if (value === "--codex") options.codex = true;
    else if (value === "--claude" || value === "--claude-code") options.claude = true;
    else if (value === "--runner") options.runner = true;
    else if (value === "--all") {
      options.opencode = true;
      options.codex = true;
      options.claude = true;
    } else if (value === "--no-web") options.startWeb = false;
    else if (value === "--center-url") options.centerUrl = requiredValue(argv, ++index, value);
    else if (value === "--listen") options.listenHost = requiredValue(argv, ++index, value);
    else if (value === "--port") options.listenPort = requiredValue(argv, ++index, value);
    else if (value === "--workspace") options.workspace = path.resolve(requiredValue(argv, ++index, value));
    else if (value === "--help" || value === "-h") options.help = true;
    else throw new Error(`Unknown option: ${value}`);
  }

  if (options.listenPort) {
    const center = new URL(options.centerUrl);
    center.port = options.listenPort;
    options.centerUrl = center.toString().replace(/\/+$/u, "");
  }
  if (!options.opencode && !options.codex && !options.claude && !options.runner) {
    options.runner = true;
  }
  return options;
}

function requiredValue(argv, index, option) {
  const value = argv[index];
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

function printHelp() {
  process.stdout.write(`Agent Message Center\n\nUsage:\n  bun run center                         start the center and a local Runner\n  bun run center --opencode --workspace <project>\n\nOptions:\n  --runner              start the persistent Runner (default)\n  --opencode            start one OpenCode adapter directly\n  --codex               start one Codex adapter directly\n  --claude              start one Claude Code adapter directly\n  --all                 start all three adapters directly\n  --workspace <path>    workspace required by direct adapters\n  --center-url <url>    internal center URL (default http://127.0.0.1:3000)\n  --listen <host>       web bind address (127.0.0.1 or 0.0.0.0)\n  --port <port>         web bind port (defaults to center URL port)\n  --no-web              connect to an already running message center\n  -h, --help            show this help\n`);
}

function resolveNodeBinary() {
  const candidates = [process.env.AGENT_MSG_CENTER_NODE_BIN];
  if (!process.versions.bun) candidates.push(process.execPath);
  candidates.push("node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
  const runtimeRoot = path.join(homedir(), ".cache/codex-runtimes");
  try {
    for (const entry of readdirSync(runtimeRoot)) {
      candidates.push(path.join(runtimeRoot, entry, "dependencies/node/bin/node"));
    }
  } catch {
    // Codex runtime discovery is an optional local fallback.
  }
  for (const candidate of candidates.filter(Boolean)) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) continue;
    const result = spawnSync(
      candidate,
      [
        "-e",
        "const [major,minor]=process.versions.node.split('.').map(Number); process.exit(!process.versions.bun && (major>22 || (major===22 && minor>=13)) ? 0 : 1)",
      ],
      { stdio: "ignore" },
    );
    if (result.status === 0) return candidate;
  }
  throw new Error("Node.js >=22.13 is required; install Node or set AGENT_MSG_CENTER_NODE_BIN");
}

function webCommand(centerUrl, nodeBinary, listenHost, listenPort) {
  const url = new URL(centerUrl);
  if (url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("The launcher can start the local web service only for a plain http://host:port URL");
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "::"].includes(listenHost)) {
    throw new Error("--listen must be a local bind address such as 127.0.0.1 or 0.0.0.0");
  }
  const devArgs = [
    path.join(ROOT, "node_modules/vinext/dist/cli.js"),
    "dev",
    "--hostname",
    listenHost,
    "--port",
    listenPort || url.port || "80",
    "--strictPort",
  ];
  return [nodeBinary, devArgs];
}

function applyLocalMigrations(nodeBinary) {
  const result = spawnSync(
    nodeBinary,
    [
      path.join(ROOT, "node_modules/wrangler/bin/wrangler.js"),
      "d1",
      "migrations",
      "apply",
      "DB",
      "--local",
      "--config",
      "wrangler.local.jsonc",
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        CI: "1",
        WRANGLER_WRITE_LOGS: "false",
        WRANGLER_LOG_PATH: ".wrangler/wrangler.log",
      },
      stdio: "inherit",
    },
  );
  if (result.status !== 0) throw new Error("Local D1 migrations failed");
}

async function rerunWithNode(nodeBinary, centerArgs = process.argv.slice(2)) {
  process.stderr.write(`[center] using Node runtime: ${nodeBinary}\n`);
  const child = spawn(nodeBinary, [fileURLToPath(import.meta.url), ...centerArgs], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
  children.push(child);
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (result.signal) throw new Error(`Agent Message Center stopped by ${result.signal}`);
  process.exitCode = result.code ?? 1;
}

async function isCenterReady(centerUrl) {
  try {
    const response = await fetch(new URL("/api/v1/health", centerUrl), {
      headers: authHeaders(),
      signal: AbortSignal.timeout(1_500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForCenter(centerUrl, child, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isCenterReady(centerUrl)) return;
    if (child && child.exitCode !== null) {
      throw new Error(`Message Center exited before it became ready (code ${child.exitCode})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Message Center did not become ready at ${centerUrl} within ${timeoutMs / 1000}s`);
}

async function waitForAdapters(centerUrl, platforms, startedAt, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [adapterResponse, sessionResponse] = await Promise.all([
        fetch(new URL("/api/v1/adapters?limit=200", centerUrl), {
          headers: authHeaders(),
          signal: AbortSignal.timeout(2_000),
        }),
        fetch(new URL("/api/v1/sessions?limit=200", centerUrl), {
          headers: authHeaders(),
          signal: AbortSignal.timeout(2_000),
        }),
      ]);
      if (adapterResponse.ok && sessionResponse.ok) {
        const adapterPayload = await adapterResponse.json();
        const sessionPayload = await sessionResponse.json();
        const adapters = adapterPayload?.data?.adapters || [];
        const sessions = sessionPayload?.data?.sessions || [];
        const ready = platforms.every((platform) => {
          const candidates = adapters.filter((adapter) =>
            adapter.platform === platform &&
            adapter.status === "online" &&
            Date.parse(adapter.last_heartbeat_at || "") >= startedAt - 5_000,
          );
          return candidates.some((adapter) => sessions.some((session) =>
            session.adapter_id === adapter.id &&
            !["offline", "closed", "error"].includes(session.state) &&
            Array.isArray(session.capabilities) &&
            session.capabilities.includes("intervention.enqueue_next"),
          ));
        });
        if (ready) return;
      }
    } catch {
      // Native hosts and adapters can take a few seconds to initialize.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Agent adapters did not register a controllable session within ${timeoutMs / 1000}s`);
}

function authHeaders() {
  const apiKey = process.env.AGENT_MSG_CENTER_API_KEY?.trim();
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function spawnChild(label, command, args, env = {}, options = {}) {
  const restartTimes = [];
  const launch = () => {
    process.stderr.write(`[center] starting ${label}\n`);
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    child.on("exit", (code, signal) => {
      if (shuttingDown) return;
      process.stderr.write(`[center] ${label} exited (${signal || (code ?? "unknown")})\n`);
      if (!options.restart) {
        shutdown(code || 1);
        return;
      }
      const now = Date.now();
      restartTimes.push(now);
      while (restartTimes[0] < now - 300_000) restartTimes.shift();
      if (restartTimes.length > 5) {
        process.stderr.write(`[center] ${label} exceeded the restart limit\n`);
        shutdown(code || 1);
        return;
      }
      const delay = Math.min(1_000 * 2 ** (restartTimes.length - 1), 15_000);
      setTimeout(launch, delay);
    });
    children.push(child);
    return child;
  };
  return launch();
}

const children = [];
let shuttingDown = false;

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const runningChildren = children.filter((child) => child.exitCode === null);
  if (!runningChildren.length) {
    process.exitCode = exitCode;
    return;
  }
  for (const child of runningChildren) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  setTimeout(() => {
    for (const child of runningChildren) {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    process.exit(exitCode);
  }, 2_000);
}

export async function runCenter(argv = process.argv.slice(2)) {
  const options = parseCenterArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }
  const directAdapters = options.opencode || options.codex || options.claude;
  if (directAdapters && !options.workspace) {
    throw new Error("--workspace <agent-project> is required (or set AGENT_WORKSPACE)");
  }
  if (options.workspace) {
    try {
      if (!statSync(options.workspace).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error(`Agent workspace is not a directory: ${options.workspace}`);
    }
  }
  const nodeBinary = resolveNodeBinary();
  if (process.versions.bun) {
    await rerunWithNode(nodeBinary, argv);
    return;
  }

  let web = null;
  if (!(await isCenterReady(options.centerUrl))) {
    if (!options.startWeb) {
      throw new Error(`No Message Center is reachable at ${options.centerUrl}`);
    }
    applyLocalMigrations(nodeBinary);
    const [command, args] = webCommand(
      options.centerUrl,
      nodeBinary,
      options.listenHost,
      options.listenPort,
    );
    web = spawnChild("message center", command, args);
  } else {
    process.stderr.write(`[center] using message center at ${options.centerUrl}\n`);
  }

  await waitForCenter(options.centerUrl, web);

  const commonEnv = {
    AGENT_MSG_CENTER_URL: options.centerUrl,
    BASE_URL: options.centerUrl,
    ...(options.workspace ? { WORKSPACE: options.workspace } : {}),
  };

  const adapterStartedAt = Date.now();
  const expectedPlatforms = [];
  if (options.runner) {
    spawnChild(
      "Runner",
      nodeBinary,
      [path.join(ROOT, "runtime/runner.mjs"), "start"],
      { ...commonEnv, AGENT_MSG_CENTER_RUNNER_STATE: path.join(ROOT, ".agent-msg-center", "runner") },
      { restart: true },
    );
  }
  if (options.opencode) {
    expectedPlatforms.push("opencode");
    spawnChild(
      "OpenCode adapter",
      nodeBinary,
      [path.join(ROOT, "adapters/opencode/main.mjs")],
      commonEnv,
      { restart: true },
    );
  }
  if (options.codex) {
    expectedPlatforms.push("codex");
    spawnChild(
      "Codex adapter",
      nodeBinary,
      [path.join(ROOT, "adapters/codex/main.mjs")],
      commonEnv,
      { restart: true },
    );
  }
  if (options.claude) {
    expectedPlatforms.push("claude-code");
    spawnChild(
      "Claude Code adapter",
      nodeBinary,
      [path.join(ROOT, "adapters/claude-code/main.mjs")],
      commonEnv,
      { restart: true },
    );
  }

  if (expectedPlatforms.length) {
    process.stderr.write(`[center] message center ready; waiting for ${expectedPlatforms.join(", ")}\n`);
    await waitForAdapters(options.centerUrl, expectedPlatforms, adapterStartedAt);
  }
  process.stderr.write(`[center] ready: ${options.centerUrl}\n`);
  await new Promise(() => {});
}

export function stopCenter(exitCode = 0) {
  shutdown(exitCode);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  runCenter().catch((error) => {
    process.stderr.write(`[center] ${error instanceof Error ? error.message : String(error)}\n`);
    shutdown(1);
  });
}
