import { spawn } from "node:child_process";

export class ClaudeCodeCliError extends Error {
  constructor(message, { exitCode = null, signal = null, stderr = "", cause } = {}) {
    super(message, { cause });
    this.name = "ClaudeCodeCliError";
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderr = stderr;
  }
}

/**
 * Executes one non-interactive Claude Code turn and exposes the documented
 * stream-json messages without coupling the message center to their shape.
 */
export class ClaudeCodeCliRunner {
  constructor({
    binary = "claude",
    cwd = process.cwd(),
    model = null,
    permissionMode = "default",
    maxTurns = 50,
    spawnImpl = spawn,
    logger = console,
  } = {}) {
    this.binary = binary;
    this.cwd = cwd;
    this.model = model;
    this.permissionMode = permissionMode;
    this.maxTurns = maxTurns;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.child = null;
  }

  async run({ prompt, resumeSessionId = null, onEvent = async () => undefined, signal } = {}) {
    if (typeof prompt !== "string" || !prompt) throw new TypeError("prompt is required");
    if (this.child) throw new ClaudeCodeCliError("Claude Code is already running");
    const args = [
      "-p",
      "--input-format",
      "text",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      this.permissionMode,
      "--max-turns",
      String(this.maxTurns),
      ...(this.model ? ["--model", this.model] : []),
      ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
    ];

    let child;
    try {
      child = this.spawnImpl(this.binary, args, {
        cwd: this.cwd,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw new ClaudeCodeCliError("Unable to start Claude Code", { cause: error });
    }
    this.child = child;
    const events = [];
    let result = null;
    let sessionId = resumeSessionId;
    let stderr = "";
    let stdoutBuffer = "";
    let callbackQueue = Promise.resolve();

    const consumeLine = (line) => {
      const normalized = line.trim();
      if (!normalized) return;
      let event;
      try {
        event = JSON.parse(normalized);
      } catch {
        this.logger.debug?.(`[claude-code-adapter] ignored non-JSON stdout: ${normalized.slice(0, 240)}`);
        return;
      }
      events.push(event);
      if (typeof event.session_id === "string" && event.session_id) sessionId = event.session_id;
      if (event.type === "result") result = event;
      callbackQueue = callbackQueue.then(() => onEvent(event));
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/u);
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) consumeLine(line);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-16_384);
    });

    let aborted = false;
    const abort = () => {
      aborted = true;
      if (child.exitCode === null) child.kill("SIGTERM");
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });

    const completion = new Promise((resolve, reject) => {
      child.once("error", (error) => reject(
        new ClaudeCodeCliError("Claude Code process failed", { stderr, cause: error }),
      ));
      child.once("close", (exitCode, exitSignal) => resolve({ exitCode, signal: exitSignal }));
    });

    child.stdin?.end(prompt);
    try {
      const completed = await completion;
      if (stdoutBuffer) consumeLine(stdoutBuffer);
      await callbackQueue;
      if (completed.exitCode !== 0) {
        throw new ClaudeCodeCliError(
          aborted ? "Claude Code turn was cancelled" : "Claude Code turn failed",
          { ...completed, stderr },
        );
      }
      return { ...completed, events, result, sessionId, stderr };
    } finally {
      signal?.removeEventListener("abort", abort);
      this.child = null;
    }
  }

  stop() {
    if (this.child?.exitCode === null) this.child.kill("SIGTERM");
  }
}

export function claudeContentBlocks(event) {
  const content = event?.message?.content;
  return Array.isArray(content) ? content : [];
}
