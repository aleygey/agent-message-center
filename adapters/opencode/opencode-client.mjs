import { randomBytes } from "node:crypto";

export class OpenCodeHttpError extends Error {
  constructor(message, { status = 0, body = null, cause } = {}) {
    super(message, { cause });
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.body = body;
  }
}

let lastIdTimestamp = 0;
let lastIdCounter = 0;

/** Generate the same time-sortable ID shape accepted by OpenCode. */
export function createOpenCodeId(prefix = "msg", timestamp = Date.now()) {
  if (timestamp !== lastIdTimestamp) {
    lastIdTimestamp = timestamp;
    lastIdCounter = 0;
  }
  lastIdCounter += 1;
  const encoded = BigInt(timestamp) * 0x1000n + BigInt(lastIdCounter);
  const timeHex = encoded.toString(16).padStart(12, "0").slice(-12);
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(14);
  let suffix = "";
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `${prefix}_${timeHex}${suffix}`;
}

export class SseDecoder {
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.buffer = "";
    this.event = "message";
    this.id = "";
    this.data = [];
  }

  push(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline === -1) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.#line(line);
    }
  }

  finish() {
    if (this.buffer) this.#line(this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer);
    this.buffer = "";
    this.#dispatch();
  }

  #line(line) {
    if (!line) {
      this.#dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    if (field === "id") this.id = value;
    if (field === "data") this.data.push(value);
  }

  #dispatch() {
    if (!this.data.length) {
      this.event = "message";
      return;
    }
    this.onMessage({ event: this.event, id: this.id, data: this.data.join("\n") });
    this.event = "message";
    this.data = [];
  }
}

export class OpenCodeClient {
  constructor({
    baseUrl,
    username = "opencode",
    password = "",
    fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
  }) {
    if (!baseUrl) throw new TypeError("baseUrl is required");
    this.baseUrl = String(baseUrl).replace(/\/+$/u, "");
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.authorization = password
      ? `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
      : "";
  }

  async request(pathname, { method = "GET", body, signal, timeout = true, accept } = {}) {
    const headers = {
      accept: accept || "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(this.authorization ? { authorization: this.authorization } : {}),
    };
    const timeoutSignal = timeout ? AbortSignal.timeout(this.timeoutMs) : null;
    const combinedSignal = signal && timeoutSignal
      ? AbortSignal.any([signal, timeoutSignal])
      : signal || timeoutSignal || undefined;
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (error) {
      throw new OpenCodeHttpError(`${method} ${pathname} could not reach OpenCode`, {
        cause: error,
      });
    }
    if (accept === "text/event-stream") return response;

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!response.ok) {
      throw new OpenCodeHttpError(
        payload?.data?.message || payload?.message || `${method} ${pathname} failed`,
        { status: response.status, body: payload },
      );
    }
    return unwrapData(payload);
  }

  health(options) {
    return this.request("/global/health", options);
  }

  projects(options) {
    return this.request("/project", options);
  }

  sessions(directory, options) {
    return this.request(withDirectory("/session", directory), options);
  }

  createSession(directory, { title, signal } = {}) {
    return this.request(withDirectory("/session", directory), {
      method: "POST",
      signal,
      body: title ? { title } : {},
    });
  }

  sessionStatuses(directory, options) {
    return this.request(withDirectory("/session/status", directory), options);
  }

  sessionMessage(sessionId, messageId, directory, options) {
    return this.request(
      withDirectory(
        `/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`,
        directory,
      ),
      options,
    );
  }

  promptAsync({ sessionId, directory, messageId, text, agent, model, signal }) {
    return this.request(
      withDirectory(`/session/${encodeURIComponent(sessionId)}/prompt_async`, directory),
      {
        method: "POST",
        signal,
        body: {
          ...(messageId ? { messageID: messageId } : {}),
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
          parts: [{ type: "text", text }],
        },
      },
    );
  }

  async subscribeGlobalEvents({ signal, onEvent }) {
    const response = await this.request("/global/event", {
      signal,
      timeout: false,
      accept: "text/event-stream",
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new OpenCodeHttpError(`GET /global/event failed with HTTP ${response.status}`, {
        status: response.status,
        body,
      });
    }
    if (!response.body) throw new OpenCodeHttpError("GET /global/event returned no body");

    const decoder = new TextDecoder();
    let eventChain = Promise.resolve();
    let eventError = null;
    const sse = new SseDecoder((message) => {
      let parsed;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        return;
      }
      eventChain = eventChain
        .then(() => onEvent(parsed, message))
        .catch((error) => {
          eventError = error;
        });
    });
    for await (const chunk of response.body) {
      sse.push(decoder.decode(chunk, { stream: true }));
      await eventChain;
      if (eventError) throw eventError;
    }
    sse.push(decoder.decode());
    sse.finish();
    await eventChain;
    if (eventError) throw eventError;
  }
}

function withDirectory(pathname, directory) {
  if (!directory) return pathname;
  const query = new URLSearchParams({ directory });
  return `${pathname}?${query}`;
}

function unwrapData(payload) {
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.hasOwn(payload, "data") &&
    Object.keys(payload).every((key) => ["data", "meta"].includes(key))
  ) {
    return payload.data;
  }
  return payload;
}
