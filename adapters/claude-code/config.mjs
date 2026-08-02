import path from "node:path";

export function loadClaudeCodeAdapterConfig(env = process.env, cwd = process.cwd()) {
  const workspace = path.resolve(env.CLAUDE_WORKSPACE || env.WORKSPACE || cwd);
  return {
    messageCenterUrl: trimUrl(
      env.AGENT_MSG_CENTER_URL || env.MESSAGE_CENTER_URL || env.BASE_URL || "http://127.0.0.1:3000",
    ),
    messageCenterApiKey:
      env.AGENT_MSG_CENTER_API_KEY || env.MESSAGE_CENTER_API_KEY || env.API_KEY || "",
    claudeBinary: String(env.CLAUDE_BIN || "claude").trim(),
    nativeInstanceId: String(env.CLAUDE_NATIVE_INSTANCE_ID || "").trim() || null,
    agentInstanceId: String(env.AGENT_INSTANCE_ID || "").trim() || null,
    workspace,
    statePath: path.resolve(
      env.CLAUDE_ADAPTER_STATE || path.join(cwd, ".agent-msg-center", "claude-code-state.json"),
    ),
    sessionName:
      String(env.CLAUDE_SESSION_NAME || "").trim() ||
      `Claude Code · ${path.basename(workspace)}`,
    initialClaudeSessionId: String(env.CLAUDE_SESSION_ID || "").trim() || null,
    model: String(env.CLAUDE_MODEL || "").trim() || null,
    permissionMode: enumValue(
      env.CLAUDE_PERMISSION_MODE,
      ["default", "acceptEdits", "plan", "bypassPermissions"],
      "default",
      "CLAUDE_PERMISSION_MODE",
    ),
    maxTurns: integer(env.CLAUDE_MAX_TURNS, 50, 1, 1_000),
    heartbeatIntervalMs: integer(env.ADAPTER_HEARTBEAT_INTERVAL_MS, 15_000, 1_000),
    deliveryPollIntervalMs: integer(env.ADAPTER_POLL_INTERVAL_MS, 2_000, 100),
    deliveryLeaseSeconds: integer(env.ADAPTER_DELIVERY_LEASE_SECONDS, 30, 5, 300),
    busyRetryMs: integer(env.CLAUDE_BUSY_RETRY_MS, 2_000, 100),
    maxInlineBytes: integer(env.CLAUDE_MAX_INLINE_BYTES, 65_536, 1_024, 1_048_576),
  };
}

function trimUrl(value) {
  return String(value).replace(/\/+$/u, "");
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
