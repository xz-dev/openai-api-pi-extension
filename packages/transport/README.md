# @xz-dev/ai-transport

独立的 HTTP 请求压缩、WebSocket 协商策略、传输标签和环境代理，不依赖 Pi。

- `createEnvironmentProxyFetch(fetch, env)` 保留调用方 fetch，通过 Undici dispatcher 支持 HTTP(S)、SOCKS 和 PAC；包装在 HTTP 压缩器内侧即可保留 `Request` 路径的代理设置。
- `resolveEnvironmentProxy(target, env)` 按目标 URL 返回代理配置；WebSocket 调用方传入 `ws:` 或 `wss:` URL，再用 `createWebSocketProxyAgent(proxy)` 创建 `ws` 的 `agent`。
- [环境变量、绕过规则与 PAC 限制](../../docs/transports.md#environment-proxies)

## 来源与许可

实现与契约测试来自 `xz-dev/pi` 的 `072847a42b0e8e7dc15df923e8874a4eeb6a5792`（`@earendil-works/pi-ai` 1.8.0）。原始 MIT 许可和 Earendil Inc. 版权声明见 [LICENSE](LICENSE)。

- `packages/ai/src/utils/request-compression.ts`：`createRequestCompressionFetch` 和 `getRequestCompressionEncoding`。
- `packages/ai/src/utils/websocket-compression.ts`：`getWebSocketCompressionPolicy` 和 `getWebSocketCompressionEncoding`。
- `packages/ai/src/utils/event-stream.ts`：`transportLabel` 及编码标签映射。
- `packages/ai/src/utils/abort.ts` 和 `packages/ai/src/utils/response-checkpoints.ts`：仅提取取消等待和 Web Crypto SHA-256 工具函数。

迁移前验证：使用 `/usr/bin/node` v26.15.0，不使用预加载脚本，原版 `@earendil-works/pi-ai` 0.84.2 缺少以上五个导出。插件的临时传输适配向注入的 fetch 发送一次原始 JSON，未添加 `Content-Encoding`。
