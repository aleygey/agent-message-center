export { defineAdapter, AdapterPluginRuntime } from "./adapter.mjs";
export { defineConnector, ConnectorPluginRuntime, makeIdempotencyKey } from "./connector.mjs";
export { PluginTestHarness } from "./testing.mjs";
export { MessageCenterClient } from "../../runtime/adapter-client.mjs";

export const PLUGIN_CONTRACT_VERSION = "1.0";
export const PLUGIN_TYPES = Object.freeze(["adapter", "connector"]);

export function validatePluginManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("plugin manifest must be an object");
  }
  for (const field of ["id", "name", "type", "version", "contract_version", "entry"]) {
    if (typeof value[field] !== "string" || !value[field].trim()) {
      throw new TypeError(`plugin manifest ${field} is required`);
    }
  }
  if (!PLUGIN_TYPES.includes(value.type)) {
    throw new TypeError(`plugin manifest type must be one of: ${PLUGIN_TYPES.join(", ")}`);
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.some((item) => typeof item !== "string")) {
    throw new TypeError("plugin manifest capabilities must be an array of strings");
  }
  return Object.freeze(structuredClone(value));
}
