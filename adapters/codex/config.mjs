import { existsSync } from "node:fs";
import path from "node:path";

export const CODEX_APP_BINARY = "/Applications/Codex.app/Contents/Resources/codex";

/** Resolve the documented Codex CLI entrypoint without consulting Desktop IPC. */
export function detectCodexBinary(
  env = process.env,
  { exists = existsSync, appBinary = CODEX_APP_BINARY } = {},
) {
  const configured = String(env.CODEX_BIN || "").trim();
  if (configured) return configured;
  if (exists(appBinary)) return appBinary;
  return "codex";
}

export function loadCodexAdapterConfig(env = process.env, cwd = process.cwd()) {
  const workspace = path.resolve(env.CODEX_WORKSPACE || env.WORKSPACE || cwd);
  return {
    messageCenterUrl: trimUrl(
      env.AGENT_MSG_CENTER_URL ||
        env.MESSAGE_CENTER_URL ||
        env.BASE_URL ||
        "http://127.0.0.1:3000",
    ),
    messageCenterApiKey:
      env.AGENT_MSG_CENTER_API_KEY || env.MESSAGE_CENTER_API_KEY || env.API_KEY || "",
    codexBinary: detectCodexBinary(env),
    nativeInstanceId: String(env.CODEX_NATIVE_INSTANCE_ID || "").trim() || null,
    agentInstanceId: String(env.AGENT_INSTANCE_ID || "").trim() || null,
    workspace,
    statePath: path.resolve(
      env.CODEX_ADAPTER_STATE || path.join(cwd, ".agent-msg-center", "codex-state.json"),
    ),
    threadAllowlist: parseList(env.CODEX_THREAD_ALLOWLIST),
    discoveryPolicy: enumValue(
      env.CODEX_DISCOVERY_POLICY || env.AGENT_SESSION_DISCOVERY_POLICY,
      ["managed_only", "workspace", "allowlist", "all"],
      "managed_only",
      "CODEX_DISCOVERY_POLICY",
    ),
    managedThreadName:
      String(env.CODEX_MANAGED_THREAD_NAME || "").trim() ||
      `Agent Message Center · ${path.basename(workspace)}`,
    approvalPolicy: enumValue(
      env.CODEX_APPROVAL_POLICY,
      ["untrusted", "on-request", "never"],
      "never",
      "CODEX_APPROVAL_POLICY",
    ),
    sandbox: enumValue(
      env.CODEX_SANDBOX,
      ["read-only", "workspace-write", "danger-full-access"],
      "workspace-write",
      "CODEX_SANDBOX",
    ),
    heartbeatIntervalMs: integer(env.ADAPTER_HEARTBEAT_INTERVAL_MS, 15_000, 1_000),
    reconcileIntervalMs: integer(env.CODEX_RECONCILE_INTERVAL_MS, 30_000, 1_000),
    deliveryPollIntervalMs: integer(env.ADAPTER_POLL_INTERVAL_MS, 2_000, 100),
    deliveryLeaseSeconds: integer(env.ADAPTER_DELIVERY_LEASE_SECONDS, 30, 5),
    busyRetryMs: integer(env.CODEX_BUSY_RETRY_MS, 2_000, 100),
    requestTimeoutMs: integer(env.CODEX_REQUEST_TIMEOUT_MS, 30_000, 1_000),
    threadPageSize: integer(env.CODEX_THREAD_PAGE_SIZE, 100, 1, 500),
    maxThreads: integer(env.CODEX_MAX_THREADS, 2_000, 1, 20_000),
    includeDeltas: env.CODEX_OBSERVE_DELTAS === "1",
  };
}

function trimUrl(value) {
  return String(value).replace(/\/+$/u, "");
}

function parseList(value) {
  return [...new Set(String(value || "").split(/[\s,]+/u).map((item) => item.trim()).filter(Boolean))];
}

function enumValue(value, allowed, fallback, label) {
  const normalized = String(value || fallback).trim();
  if (!allowed.includes(normalized)) {
    throw new TypeError(`${label} must be one of: ${allowed.join(", ")}`);
  }
  return normalized;
}

function integer(value, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new TypeError(`Expected an integer between ${minimum} and ${maximum}, received ${value}`);
  }
  return parsed;
}
