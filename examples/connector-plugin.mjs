import {
  ConnectorPluginRuntime,
  defineConnector,
  makeIdempotencyKey,
} from "../packages/plugin-sdk/index.mjs";

/**
 * Minimal Connector Plugin example. Replace the `receive` input with the
 * webhook, email, chat or queue payload supplied by the external provider.
 */
export const connector = defineConnector({
  id: "example.external-message",
  name: "External Message Example",
  version: "1.0.0",
  async receive(input, runtime) {
    if (!input || typeof input !== "object") throw new TypeError("input must be an object");
    if (typeof input.id !== "string" || typeof input.text !== "string") {
      throw new TypeError("input.id and input.text are required");
    }
    return runtime.publishEvent({
      id: input.id,
      source: input.source || "example://external-message",
      type: input.type || "external.message.received",
      subject: input.subject,
      data: { text: input.text, raw: input.raw || null },
      targetSessionId: input.session_id,
      idempotencyKey: makeIdempotencyKey("example", input.id),
    });
  },
});

export function createRuntime({ centerUrl, apiKey = "", fetchImpl } = {}) {
  return new ConnectorPluginRuntime({ centerUrl, apiKey, fetchImpl });
}
