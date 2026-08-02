import { randomBytes } from "node:crypto";
import path from "node:path";

export function loadOpenCodeAdapterConfig(env = process.env, cwd = process.cwd()) {
  const opencodeUrl = trimUrl(env.OPENCODE_URL || "");
  const mode = opencodeUrl ? "attach" : "managed";
  return {
    messageCenterUrl: trimUrl(
      env.AGENT_MSG_CENTER_URL ||
        env.MESSAGE_CENTER_URL ||
        env.BASE_URL ||
        "http://127.0.0.1:3000",
    ),
    messageCenterApiKey:
      env.AGENT_MSG_CENTER_API_KEY || env.MESSAGE_CENTER_API_KEY || env.API_KEY || "",
    mode,
    opencodeUrl,
    opencodeBinary: env.OPENCODE_BIN || "opencode",
    opencodeHostname: String(env.OPENCODE_HOSTNAME || "127.0.0.1").trim(),
    opencodePort: integer(env.OPENCODE_PORT, 0, 0, 65_535),
    opencodeUsername: env.OPENCODE_USERNAME || "opencode",
    opencodePassword:
      env.OPENCODE_PASSWORD || randomBytes(24).toString("base64url"),
    workspace: path.resolve(env.OPENCODE_WORKSPACE || env.WORKSPACE || cwd),
    discoveryPolicy: enumValue(
      env.OPENCODE_DISCOVERY_POLICY || env.AGENT_SESSION_DISCOVERY_POLICY,
      ["managed_only", "workspace", "allowlist", "all"],
      mode === "managed" ? "managed_only" : "workspace",
      "OPENCODE_DISCOVERY_POLICY",
    ),
    sessionAllowlist: parseList(env.OPENCODE_SESSION_ALLOWLIST),
    agentInstanceId: String(env.AGENT_INSTANCE_ID || "").trim() || null,
    statePath: path.resolve(
      env.OPENCODE_ADAPTER_STATE || path.join(cwd, ".agent-msg-center", "opencode-state.json"),
    ),
    heartbeatIntervalMs: integer(env.ADAPTER_HEARTBEAT_INTERVAL_MS, 15_000, 1_000),
    reconcileIntervalMs: integer(env.OPENCODE_RECONCILE_INTERVAL_MS, 30_000, 1_000),
    deliveryPollIntervalMs: integer(env.ADAPTER_POLL_INTERVAL_MS, 2_000, 100),
    deliveryLeaseSeconds: integer(env.ADAPTER_DELIVERY_LEASE_SECONDS, 30, 5),
    busyRetryMs: integer(env.OPENCODE_BUSY_RETRY_MS, 2_000, 100),
  };
}

function trimUrl(value) {
  return String(value).replace(/\/+$/u, "");
}

function integer(value, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new TypeError(`Expected an integer between ${minimum} and ${maximum}, received ${value}`);
  }
  return parsed;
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
