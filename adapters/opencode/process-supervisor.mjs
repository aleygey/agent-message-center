import { spawn } from "node:child_process";
import net from "node:net";
import { OpenCodeClient } from "./opencode-client.mjs";

export async function reserveFreePort(hostname = "127.0.0.1") {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, hostname, resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (!port) throw new Error("Unable to allocate a local port for OpenCode");
  return port;
}

export class ManagedOpenCodeProcess {
  constructor({
    binary = "opencode",
    prefixArgs = [],
    hostname = "127.0.0.1",
    port = 0,
    cwd = process.cwd(),
    username = "opencode",
    password,
    startupTimeoutMs = 30_000,
    spawnImpl = spawn,
    fetchImpl = globalThis.fetch,
    logger = console,
  } = {}) {
    if (!password) throw new TypeError("A managed OpenCode server requires a password");
    this.binary = binary;
    this.prefixArgs = prefixArgs;
    this.hostname = hostname;
    this.port = port;
    this.cwd = cwd;
    this.username = username;
    this.password = password;
    this.startupTimeoutMs = startupTimeoutMs;
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.child = null;
    this.logTail = [];
  }

  get running() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async start() {
    if (this.running) return this.connection();
    if (!this.port) this.port = await reserveFreePort(this.hostname);
    const args = [
      ...this.prefixArgs,
      "serve",
      "--hostname",
      this.hostname,
      "--port",
      String(this.port),
    ];
    const child = this.spawnImpl(this.binary, args, {
      cwd: this.cwd,
      env: {
        ...process.env,
        OPENCODE_SERVER_USERNAME: this.username,
        OPENCODE_SERVER_PASSWORD: this.password,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout?.on("data", (chunk) => this.#remember(chunk));
    child.stderr?.on("data", (chunk) => this.#remember(chunk));

    const spawnFailure = new Promise((_, reject) => {
      child.once("error", (error) => reject(new Error("Unable to start OpenCode", { cause: error })));
      child.once("exit", (code, signal) => {
        if (!this.ready) {
          reject(
            new Error(
              `OpenCode exited before it became ready (code=${code}, signal=${signal})${this.#diagnostics()}`,
            ),
          );
        }
      });
    });
    const readiness = this.#waitUntilReady();
    try {
      await Promise.race([readiness, spawnFailure]);
      this.ready = true;
      return this.connection();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  connection() {
    return {
      baseUrl: `http://${this.hostname}:${this.port}`,
      username: this.username,
      password: this.password,
      pid: this.child?.pid ?? null,
    };
  }

  async stop({ graceMs = 3_000 } = {}) {
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (!child || child.exitCode !== null) return;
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

  async #waitUntilReady() {
    const deadline = Date.now() + this.startupTimeoutMs;
    const client = new OpenCodeClient({
      baseUrl: `http://${this.hostname}:${this.port}`,
      username: this.username,
      password: this.password,
      fetchImpl: this.fetchImpl,
      timeoutMs: 1_000,
    });
    let latestError;
    while (Date.now() < deadline) {
      try {
        const health = await client.health();
        if (health?.healthy === true) return;
      } catch (error) {
        latestError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`OpenCode did not become ready${this.#diagnostics()}`, { cause: latestError });
  }

  #remember(chunk) {
    const lines = String(chunk).split(/\r?\n/u).filter(Boolean);
    this.logTail.push(...lines);
    if (this.logTail.length > 20) this.logTail.splice(0, this.logTail.length - 20);
    for (const line of lines) this.logger.debug?.(`[opencode] ${line}`);
  }

  #diagnostics() {
    return this.logTail.length ? `\n${this.logTail.join("\n")}` : "";
  }
}
