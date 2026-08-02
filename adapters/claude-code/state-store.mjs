import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function createInitialClaudeState() {
  return {
    version: 1,
    profileId: randomUUID(),
    adapterId: null,
    connectionId: null,
    centerSessionId: null,
    logicalSessionId: `managed:${randomUUID()}`,
    claudeSessionId: null,
    sequence: 0,
    deliveries: {},
  };
}

export class ClaudeStateStore {
  constructor(filePath, { initial = createInitialClaudeState() } = {}) {
    this.filePath = path.resolve(filePath);
    this.data = structuredClone(initial);
    this.loaded = false;
    this.queue = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this.snapshot();
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new TypeError("state file must contain a JSON object");
      }
      const initial = createInitialClaudeState();
      this.data = {
        ...initial,
        ...parsed,
        deliveries: objectOrEmpty(parsed.deliveries),
      };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new Error(`Unable to read Claude Code adapter state at ${this.filePath}`, {
          cause: error,
        });
      }
      await this.#write();
    }
    this.loaded = true;
    return this.snapshot();
  }

  snapshot() {
    return structuredClone(this.data);
  }

  async update(mutator) {
    const operation = this.queue.then(async () => {
      const result = await mutator(this.data);
      await this.#write();
      return result;
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  async flush() {
    await this.queue;
  }

  async #write() {
    const directory = path.dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporary = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporary, `${JSON.stringify(this.data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, this.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function objectOrEmpty(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
