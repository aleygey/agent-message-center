import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { ConnectorPluginRuntime, makeIdempotencyKey } from "../../packages/plugin-sdk/index.mjs";

export class ScheduleConnector {
  constructor({
    centerUrl = "http://127.0.0.1:3000",
    apiKey = "",
    configPath,
    statePath,
    runtime,
    now = Date.now,
    logger = console,
  } = {}) {
    if (!configPath) throw new TypeError("configPath is required");
    this.configPath = path.resolve(configPath);
    this.statePath = path.resolve(statePath || `${this.configPath}.state.json`);
    this.runtime = runtime || new ConnectorPluginRuntime({ centerUrl, apiKey });
    this.now = now;
    this.logger = logger;
    this.config = { schedules: [] };
    this.state = { version: 1, schedules: {} };
    this.timer = null;
  }

  async initialize() {
    this.config = validateConfig(JSON.parse(await readFile(this.configPath, "utf8")));
    try {
      const stored = JSON.parse(await readFile(this.statePath, "utf8"));
      if (stored && typeof stored === "object") this.state = { ...this.state, ...stored };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return this.snapshot();
  }

  snapshot() {
    return structuredClone({ config: this.config, state: this.state });
  }

  async start({ intervalMs = 1_000 } = {}) {
    await this.initialize();
    await this.runDue();
    this.timer = setInterval(() => {
      this.runDue().catch((error) => this.logger.error?.(`[schedule-connector] ${error.message}`));
    }, intervalMs);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    await this.#save();
  }

  async runDue(at = this.now()) {
    const results = [];
    for (const schedule of this.config.schedules) {
      if (!schedule.enabled) continue;
      const dueAt = nextDueAt(schedule, this.state.schedules[schedule.id], at);
      if (dueAt === null || dueAt > at) continue;
      const occurrence = new Date(dueAt).toISOString();
      const result = await this.runtime.publishEvent({
        id: `${schedule.id}:${dueAt}`,
        source: schedule.event.source || `schedule://${schedule.id}`,
        type: schedule.event.type,
        subject: schedule.event.subject,
        data: schedule.event.data,
        targetSessionId: schedule.event.target_session_id,
        extensions: { schedule_id: schedule.id, scheduled_at: occurrence },
        idempotencyKey: makeIdempotencyKey("schedule", schedule.id, dueAt),
      });
      this.state.schedules[schedule.id] = { last_due_at: dueAt, last_run_at: at };
      await this.#save();
      results.push({ schedule_id: schedule.id, due_at: occurrence, result });
    }
    return results;
  }

  async #save() {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.statePath);
  }
}

export function validateConfig(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.schedules)) {
    throw new TypeError("Schedule config requires a schedules array");
  }
  const ids = new Set();
  const schedules = value.schedules.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeError(`schedules[${index}] must be an object`);
    }
    const id = requiredString(item.id, `schedules[${index}].id`);
    if (ids.has(id)) throw new TypeError(`Duplicate schedule id: ${id}`);
    ids.add(id);
    const at = item.at ? Date.parse(item.at) : null;
    const everySeconds = item.every_seconds ?? null;
    if (at === null && everySeconds === null) {
      throw new TypeError(`${id} requires at or every_seconds`);
    }
    if (item.at && !Number.isFinite(at)) throw new TypeError(`${id}.at must be ISO-8601`);
    if (everySeconds !== null && (!Number.isSafeInteger(everySeconds) || everySeconds < 1)) {
      throw new TypeError(`${id}.every_seconds must be a positive integer`);
    }
    if (!item.event || typeof item.event !== "object" || Array.isArray(item.event)) {
      throw new TypeError(`${id}.event must be an object`);
    }
    return {
      id,
      enabled: item.enabled !== false,
      at,
      everySeconds,
      event: {
        source: optionalString(item.event.source),
        type: requiredString(item.event.type, `${id}.event.type`),
        subject: optionalString(item.event.subject),
        data: item.event.data && typeof item.event.data === "object" ? item.event.data : {},
        target_session_id: optionalString(item.event.target_session_id),
      },
    };
  });
  return { schedules };
}

function nextDueAt(schedule, state, now) {
  if (schedule.everySeconds) {
    const first = schedule.at ?? now;
    if (!state?.last_due_at) return first;
    return state.last_due_at + schedule.everySeconds * 1_000;
  }
  if (!state?.last_due_at) return schedule.at;
  return null;
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} is required`);
  return value.trim();
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
