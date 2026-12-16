# @xz-dev/ai-transport

独立的 HTTP 请求压缩、WebSocket 协商策略与传输标签，不依赖 Pi。

## 来源与许可

实现与契约测试来自 `xz-dev/pi` 的 `072847a42b0e8e7dc15df923e8874a4eeb6a5792`（`@earendil-works/pi-ai` 1.8.0）。原始 MIT 许可和 Earendil Inc. 版权声明见 [LICENSE](LICENSE)。

- `packages/ai/src/utils/request-compression.ts`：`createRequestCompressionFetch` 和 `getRequestCompressionEncoding`。
- `packages/ai/src/utils/websocket-compression.ts`：`getWebSocketCompressionPolicy` 和 `getWebSocketCompressionEncoding`。
- `packages/ai/src/utils/event-stream.ts`：`transportLabel` 及编码标签映射。
- `packages/ai/src/utils/abort.ts` 和 `packages/ai/src/utils/response-checkpoints.ts`：仅提取取消等待和 Web Crypto SHA-256 工具函数。

迁移前验证：使用 `/usr/bin/node` v26.15.0，不使用预加载脚本，原版 `@earendil-works/pi-ai` 0.84.2 缺少以上五个导出。插件的临时传输适配向注入的 fetch 发送一次原始 JSON，未添加 `Content-Encoding`。
