import assert from "node:assert/strict";
import test from "node:test";
import {
  MessageCenterClient,
  TOOLS,
  createMcpDispatcher,
} from "../connectors/mcp/server.mjs";

test("MCP connector advertises the small user-facing tool set", async () => {
  const calls = [];
  const dispatch = createMcpDispatcher({
    listSessions: async (args) => (calls.push(["list", args]), { sessions: [] }),
    send: async (args) => (calls.push(["send", args]), { message_id: "int_1", status: "queued" }),
    status: async (args) => (calls.push(["status", args]), { intervention: { id: "int_1" } }),
    activity: async (args) => (calls.push(["activity", args]), { items: [] }),
    publishEvent: async (args) => (calls.push(["event", args]), { event: { id: "evt_1" } }),
  });

  const initialized = await dispatch({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  assert.equal(initialized.result.protocolVersion, "2025-06-18");
  assert.deepEqual(initialized.result.capabilities, { tools: { listChanged: false } });

  const listed = await dispatch({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
    "list_agent_sessions",
    "send_to_agent",
    "get_message_status",
    "get_recent_agent_activity",
    "publish_agent_event",
  ]);
  assert.equal(TOOLS.length, 5);

  const sent = await dispatch({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "send_to_agent",
      arguments: { session_id: "ses_1", message: "run the tests", idempotency_key: "mail-1" },
    },
  });
  assert.equal(sent.result.structuredContent.message_id, "int_1");
  assert.deepEqual(calls[0], [
    "send",
    { session_id: "ses_1", message: "run the tests", idempotency_key: "mail-1" },
  ]);

  const published = await dispatch({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "publish_agent_event",
      arguments: { type: "mail.received", data: { text: "hello" } },
    },
  });
  assert.equal(published.result.structuredContent.event.id, "evt_1");
  assert.deepEqual(calls[1], ["event", { type: "mail.received", data: { text: "hello" } }]);
});

test("MCP connector returns tool errors without breaking JSON-RPC", async () => {
  const dispatch = createMcpDispatcher({
    send: async () => {
      throw Object.assign(new Error("session is offline"), { code: "SESSION_OFFLINE" });
    },
  });
  const response = await dispatch({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "send_to_agent", arguments: { session_id: "ses_1", message: "hello" } },
  });
  assert.equal(response.result.isError, true);
  assert.equal(response.result._meta.code, "SESSION_OFFLINE");
  assert.match(response.result.content[0].text, /offline/u);
});

test("MessageCenterClient maps REST responses to MCP-facing session data", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push([String(url), init]);
    if (String(url).includes("/sessions")) {
      return Response.json({
        data: {
          sessions: [{
            id: "ses_1",
            adapter_id: "adp_1",
            state: "idle",
            capabilities: ["intervention.enqueue_next"],
          }, {
            id: "ses_read_only",
            adapter_id: "adp_1",
            state: "idle",
            capabilities: ["session.state.report"],
          }],
        },
      });
    }
    if (String(url).includes("/adapters")) {
      return Response.json({ data: { adapters: [{ id: "adp_1", platform: "opencode" }] } });
    }
    throw new Error("unexpected request");
  };
  const client = new MessageCenterClient({
    baseUrl: "http://127.0.0.1:3000",
    apiKey: "secret",
    fetchImpl,
  });
  const result = await client.listSessions({ platform: "opencode" });
  assert.deepEqual(result.sessions, [
    {
      id: "ses_1",
      name: "ses_1",
      platform: "opencode",
      state: "idle",
      workspace: null,
      capabilities: ["intervention.enqueue_next"],
      can_receive_tasks: true,
      updated_at: null,
    },
  ]);
  assert.equal(requests.length, 2);
  for (const [, init] of requests) {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer secret");
  }
});

test("MessageCenterClient returns one status id from the simple send endpoint", async () => {
  let requestBody;
  const client = new MessageCenterClient({
    baseUrl: "http://127.0.0.1:3000",
    fetchImpl: async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return Response.json({
        data: {
          message: { intervention_id: "int_42", session_id: "ses_7" },
          intervention: { id: "int_42", status: "queued" },
          delivery: { id: "dvy_9", status: "queued" },
        },
      });
    },
  });
  const result = await client.send({ session_id: "ses_7", message: "hello", source: "mail" });
  assert.deepEqual(requestBody, { session_id: "ses_7", text: "hello", source: "mail" });
  assert.deepEqual(result, {
    message_id: "int_42",
    session_id: "ses_7",
    status: "queued",
    delivery_id: "dvy_9",
  });
});

test("MCP stdio entrypoint exports its dispatcher", () => {
  assert.equal(typeof createMcpDispatcher, "function");
});
