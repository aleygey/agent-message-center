/**
 * Small, dependency-free client used by native Agent adapters.
 *
 * It deliberately models only the adapter-facing Agent Message Center API so
 * native drivers can be tested without importing the web application runtime.
 */

export class AdapterHttpError extends Error {
  constructor(message, { status = 0, code = "HTTP_ERROR", details = null, cause } = {}) {
    super(message, { cause });
    this.name = "AdapterHttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class MessageCenterClient {
  constructor({
    baseUrl = "http://127.0.0.1:3000",
    apiKey = "",
    fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
  } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
    this.baseUrl = String(baseUrl).replace(/\/+$/u, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(pathname, { method = "GET", body, headers = {}, signal, timeoutMs } = {}) {
    const requestHeaders = {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...headers,
    };
    const timeoutSignal = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (error) {
      throw new AdapterHttpError(`${method} ${pathname} could not reach the message center`, {
        code: error?.name === "TimeoutError" ? "REQUEST_TIMEOUT" : "NETWORK_ERROR",
        cause: error,
      });
    }

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        throw new AdapterHttpError(
          `${method} ${pathname} returned non-JSON (${response.status})`,
          { status: response.status, code: "INVALID_RESPONSE", cause: error },
        );
      }
    }
    if (!response.ok) {
      const remote = payload?.error;
      throw new AdapterHttpError(
        remote?.message || `${method} ${pathname} failed with HTTP ${response.status}`,
        {
          status: response.status,
          code: remote?.code || `HTTP_${response.status}`,
          details: remote?.details ?? null,
        },
      );
    }
    return payload?.data ?? payload;
  }

  registerAdapter(adapter) {
    return this.request("/api/v1/adapters", { method: "POST", body: adapter });
  }

  registerSession(session) {
    return this.request("/api/v1/sessions", { method: "POST", body: session });
  }

  heartbeat(adapterId, heartbeat) {
    return this.request(
      `/api/v1/adapters/${encodeURIComponent(adapterId)}/heartbeat`,
      { method: "POST", body: heartbeat },
    );
  }

  async pollDeliveries(adapterId, { limit = 10, leaseSeconds = 30, signal } = {}) {
    const query = new URLSearchParams({
      limit: String(limit),
      lease_seconds: String(leaseSeconds),
    });
    const result = await this.request(
      `/api/v1/adapters/${encodeURIComponent(adapterId)}/deliveries?${query}`,
      { signal },
    );
    return result?.deliveries ?? [];
  }

  acknowledgeDelivery(deliveryId, acknowledgement) {
    return this.request(`/api/v1/deliveries/${encodeURIComponent(deliveryId)}/ack`, {
      method: "POST",
      body: acknowledgement,
    });
  }

  publishObservation(observation) {
    return this.request("/api/v1/observations", {
      method: "POST",
      body: observation,
    });
  }

  publishOutcome(outcome) {
    return this.request("/api/v1/outcomes", {
      method: "POST",
      body: outcome,
    });
  }
}
