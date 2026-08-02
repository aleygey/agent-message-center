import { MessageCenterClient } from "./adapter-client.mjs";

export class RunnerClient extends MessageCenterClient {
  registerRunner(runner) {
    return this.request("/api/v1/runners", { method: "POST", body: runner });
  }

  heartbeatRunner(runnerId, heartbeat) {
    return this.request(`/api/v1/runners/${encodeURIComponent(runnerId)}/heartbeat`, {
      method: "POST",
      body: heartbeat,
    });
  }

  assignments(runnerId) {
    return this.request(`/api/v1/runners/${encodeURIComponent(runnerId)}/assignments`);
  }

  reportInstance(instanceId, report) {
    return this.request(`/api/v1/agent-instances/${encodeURIComponent(instanceId)}/status`, {
      method: "POST",
      body: report,
    });
  }

  listAdapters() {
    return this.request("/api/v1/adapters?limit=200");
  }
}
