# Plugin SDK 1.0

Plugin 是可运行的 Adapter 或 Connector 扩展包；SDK 是扩展包使用的公共代码。二者的稳定兼容边界由 `contract_version` 表示。

## 目录

```text
my-plugin/
├── plugin.json
└── main.mjs
```

Manifest：

```json
{
  "id": "example.mail",
  "name": "Example Mail",
  "type": "connector",
  "version": "1.0.0",
  "contract_version": "1.0",
  "entry": "./main.mjs",
  "capabilities": ["event.publish"]
}
```

## Connector

Connector 接收邮件、聊天、Webhook、消息队列或定时器的原生数据，然后发布 Event 或直接发送消息：

```js
import {
  ConnectorPluginRuntime,
  defineConnector,
  makeIdempotencyKey,
} from "@agent-message-center/plugin-sdk";

export const plugin = defineConnector({
  async receive(message, runtime) {
    return runtime.publishEvent({
      id: message.id,
      source: "mailbox://support",
      type: "email.received",
      data: { text: message.text },
      targetSessionId: message.sessionId,
      idempotencyKey: makeIdempotencyKey("mail", message.id),
    });
  },
});

const runtime = new ConnectorPluginRuntime({
  centerUrl: process.env.AGENT_MSG_CENTER_URL,
  apiKey: process.env.AGENT_MSG_CENTER_API_KEY,
});
```

`ConnectorPluginRuntime` 提供 `send`、`publishEvent` 和 `listEvents`。完整可导入示例见 `examples/connector-plugin.mjs`。

## Adapter

Adapter 把原生 Agent 的 Session、Turn、消息和工具事件映射到平台协议：

```js
import { defineAdapter } from "@agent-message-center/plugin-sdk";

export const plugin = defineAdapter({
  async start(runtime) {
    // 注册 Adapter/Session，轮询 Delivery，发布 Observation 与 Outcome。
  },
  async stop(runtime) {
    runtime.stop();
  },
});
```

`AdapterPluginRuntime.every()` 管理可停止的周期任务。HTTP 客户端提供 Adapter、Session、Heartbeat、Delivery、ACK、Observation 和 Outcome 方法。

## 版本

- `contract_version`：Plugin 与消息中心之间的协议版本；
- `version`：Plugin 包版本；
- `native_api_version`：Adapter 所连接原生 Agent 的 API/CLI 版本。

Runner 读取 `plugin.json`，按 `platform` 选择 Adapter，并将工作目录、发现策略、权限配置和实例 ID 作为环境变量交给 Plugin。
