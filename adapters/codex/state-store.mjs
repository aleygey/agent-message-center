import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function createInitialCodexState() {
  return {
    version: 1,
    profileId: randomUUID(),
    adapterId: null,
    connectionId: null,
    managedThreads: {},
    sessions: {},
    deliveries: {},
  };
}

/** Small serialized ledger used to make native delivery replay idempotent. */
export class CodexStateStore {
  constructor(filePath, { initial = createInitialCodexState() } = {}) {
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
      this.data = {
        ...createInitialCodexState(),
        ...parsed,
        managedThreads: objectOrEmpty(parsed.managedThreads),
        sessions: objectOrEmpty(parsed.sessions),
        deliveries: objectOrEmpty(parsed.deliveries),
      };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw new Error(`Unable to read Codex adapter state at ${this.filePath}`, {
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
