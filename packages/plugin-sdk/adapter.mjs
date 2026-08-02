import { MessageCenterClient } from "../../runtime/adapter-client.mjs";

export function defineAdapter(definition) {
  requireFunction(definition, "start");
  requireFunction(definition, "stop");
  return Object.freeze({ type: "adapter", ...definition });
}

export class AdapterPluginRuntime {
  constructor({ centerUrl, apiKey = "", fetchImpl = globalThis.fetch, logger = console } = {}) {
    this.client = new MessageCenterClient({ baseUrl: centerUrl, apiKey, fetchImpl });
    this.logger = logger;
    this.timers = new Set();
  }

  every(intervalMs, task) {
    const timer = setInterval(() => Promise.resolve(task()).catch((error) => {
      this.logger.error?.(`[plugin-sdk] periodic task failed: ${error.message}`);
    }), intervalMs);
    this.timers.add(timer);
    return timer;
  }

  stop() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
  }
}

function requireFunction(value, key) {
  if (!value || typeof value[key] !== "function") {
    throw new TypeError(`adapter ${key} hook is required`);
  }
}
