import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";

export class CodexAppServerRpcError extends Error {
  constructor(message, { code = 0, data = null, method = null } = {}) {
    super(message);
    this.name = "CodexAppServerRpcError";
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

/**
 * Dependency-free client for the documented `codex app-server --stdio` JSONL
 * protocol. A ChildProcess-like object may be injected for deterministic tests.
 */
export class CodexAppServerClient extends EventEmitter {
  constructor({
    binary = "codex",
    args = ["app-server", "--stdio"],
    cwd = process.cwd(),
    env = process.env,
    childProcess = null,
    spawnImpl = spawn,
    requestTimeoutMs = 30_000,
    logger = console,
    clientInfo = {
      name: "agent-message-center",
      title: "Agent Message Center",
      version: "0.1.0",
    },
  } = {}) {
    super();
    this.binary = binary;
    this.args = [...args];
    this.cwd = cwd;
    this.env = env;
    this.child = childProcess;
    this.spawnImpl = spawnImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.logger = logger;
    this.clientInfo = clientInfo;
    this.ownsProcess = !childProcess;
    this.nextRequestId = 1;
    this.pending = new Map();
    this.decoder = new StringDecoder("utf8");
    this.buffer = "";
    this.started = false;
    this.initialized = false;
    this.initializeResult = null;
    this.stderrTail = [];
  }

  get running() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async start() {
    if (this.initialized) return this.initializeResult;
    if (!this.child) {
      this.child = this.spawnImpl(this.binary, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    this.#attach(this.child);
    const result = await this.request("initialize", {
      clientInfo: this.clientInfo,
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    });
    this.notify("initialized");
    this.initializeResult = result;
    this.initialized = true;
    return result;
  }

  request(method, params = undefined, { signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.child || !this.started) {
      return Promise.reject(new Error("Codex app-server client has not been started"));
    }
    const id = this.nextRequestId++;
    const message = { method, id, ...(params === undefined ? {} : { params }) };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason || new Error(`${method} aborted`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new CodexAppServerRpcError(`${method} timed out after ${timeoutMs}ms`, {
            code: -32_001,
            method,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      try {
        this.#write(message);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  notify(method, params = undefined) {
    this.#write({ method, ...(params === undefined ? {} : { params }) });
  }

  respond(id, result) {
    this.#write({ id, result });
  }

  respondError(id, code, message, data = undefined) {
    this.#write({
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  async stop({ graceMs = 3_000 } = {}) {
    const child = this.child;
    this.child = null;
    this.started = false;
    this.initialized = false;
    if (!child) return;
    this.#failPending(new Error("Codex app-server client stopped"));
    if (!this.ownsProcess || child.exitCode !== null || child.killed) return;
    child.stdin?.end();
    child.kill("SIGTERM");
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), graceMs)),
    ]);
    if (timedOut && child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }

  #attach(child) {
    if (this.started) return;
    if (!child?.stdin || !child?.stdout) {
      throw new TypeError("childProcess must expose stdin and stdout streams");
    }
    this.started = true;
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stdout.on("end", () => this.#finishDecoder());
    child.stderr?.on("data", (chunk) => this.#onStderr(chunk));
    child.once?.("error", (error) => this.#onExit(error));
    child.once?.("exit", (code, signal) => {
      this.#onExit(
        new Error(
          `Codex app-server exited (code=${code}, signal=${signal})${this.#diagnostics()}`,
        ),
      );
    });
  }

  #write(message) {
    if (!this.child?.stdin?.writable) throw new Error("Codex app-server stdin is not writable");
    this.child.stdin.write(`${JSON.stringify(message)}\n`, "utf8");
  }

  #onData(chunk) {
    this.buffer += this.decoder.write(chunk);
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.#onLine(line);
    }
  }

  #finishDecoder() {
    this.buffer += this.decoder.end();
    if (this.buffer.trim()) this.#onLine(this.buffer);
    this.buffer = "";
  }

  #onLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      const protocolError = new Error(`Invalid JSONL from Codex app-server: ${line.slice(0, 240)}`, {
        cause: error,
      });
      this.emit("protocolError", protocolError);
      return;
    }

    if (Object.hasOwn(message, "id") && (Object.hasOwn(message, "result") || message.error)) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        this.emit("orphanResponse", message);
        return;
      }
      if (message.error) {
        pending.reject(
          new CodexAppServerRpcError(message.error.message || `${pending.method} failed`, {
            code: message.error.code,
            data: message.error.data ?? null,
            method: pending.method,
          }),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method !== "string") {
      this.emit("protocolError", new Error("Codex app-server message has no method"));
      return;
    }
    if (Object.hasOwn(message, "id")) {
      const responder = {
        result: (value) => this.respond(message.id, value),
        error: (code, text, data) => this.respondError(message.id, code, text, data),
      };
      if (this.listenerCount("request") === 0) {
        responder.error(-32_601, `Unsupported server request: ${message.method}`);
      } else {
        this.emit("request", message, responder);
      }
      return;
    }
    this.emit("notification", message);
  }

  #onStderr(chunk) {
    const lines = String(chunk).split(/\r?\n/u).filter(Boolean);
    this.stderrTail.push(...lines);
    if (this.stderrTail.length > 30) this.stderrTail.splice(0, this.stderrTail.length - 30);
    for (const line of lines) this.logger.debug?.(`[codex-app-server] ${line}`);
  }

  #onExit(error) {
    this.#failPending(error);
    this.emit("serverExit", error);
  }

  #failPending(error) {
    for (const pending of [...this.pending.values()]) pending.reject(error);
  }

  #diagnostics() {
    return this.stderrTail.length ? `\n${this.stderrTail.join("\n")}` : "";
  }
}

export function parseCodexNativeVersion(initializeResult) {
  const userAgent = String(initializeResult?.userAgent || "");
  return userAgent.match(/(?:Codex Desktop|codex-cli)\/([^\s;]+)/u)?.[1] || null;
}
