import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function initialRunnerState() {
  return {
    version: 1,
    nativeRunnerId: randomUUID(),
    runnerId: null,
    connectionId: null,
    instances: {},
  };
}

export class RunnerStateStore {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    this.data = initialRunnerState();
    this.loaded = false;
    this.queue = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this.snapshot();
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      this.data = {
        ...initialRunnerState(),
        ...parsed,
        instances: parsed?.instances && typeof parsed.instances === "object" ? parsed.instances : {},
      };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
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
      await mutator(this.data);
      await this.#write();
      return this.snapshot();
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  async flush() {
    await this.queue;
  }

  async #write() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(this.data, null, 2)}\n`, {
        mode: 0o600,
        encoding: "utf8",
      });
      await rename(temporary, this.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
