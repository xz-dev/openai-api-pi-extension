## Context

基线 `c76af2d` 直接重导出五个 fork 符号。工作区的临时透传补丁只解决缺失导出，不能作为原版验收结果。`index.ts` 两个流入口都从宿主 `/compat` 获取 `openAIResponsesApi()`，注入 `bridge.fetch`；桥先读 JSON，再决定走 WS 还是 HTTP。现有测试预加载可以遮蔽原版缺失导出。

## Goals / Non-Goals

**Goals:** 让同一个插件包在原版和 fork 上实现同样的上传策略，并让 HTTP 与 WebSocket 发送都支持跨平台环境代理。

**Non-Goals:** 不复制 pi-ai、OpenAI SDK、WS 帧实现或整个 fork 工具目录。不重写现有连接恢复，不保证自动获得被桥替代的原生 WS 调度改进。

## Decisions

1. 本仓 `packages/transport` 独立发布 ESM 与类型声明，暂名 `@xz-dev/ai-transport`。插件保持根包和现有安装名。用普通兼容 semver 依赖和锁文件，不发布本地路径。独立包而非插件子路径，避免 pi-ai 反向安装插件及其 peer。无需引入新构建框架。
2. 从配对仓的 `packages/ai/src/utils/{request-compression,websocket-compression}.ts` 迁入策略及对应测试，仅从 `event-stream.ts` 提取标签映射和格式化。保留来源和许可。哈希、取消等待只用平台能力及最小必要逻辑，不带入 checkpoint 或事件流模块。沿用动态 zlib 加载、运行时编码可用性、并发探测、凭据隔离和现有重发界限。通用契约测试只维护一份。
3. `src/request-compression.ts` 通过命名空间检查 `createRequestCompressionFetch`、`getRequestCompressionEncoding`、`getWebSocketCompressionPolicy`、`getWebSocketCompressionEncoding`、`transportLabel`。五者完整时整组使用宿主，否则整组使用包；不能把写入响应 WeakMap 的函数与另一实例的读取函数混用。选择发生在发送前，不因运行错误切换实现。即使插件与宿主各安装一份包，完整宿主也只有一份活跃状态。
4. 保留 `stream`、`streamSimple` 对宿主请求构造、转换和事件解析的委托。只在最终 HTTP 发送包装调用方 fetch，WS 由现有 SDK 协商。避免逐字段重建上游请求。若上游增加原生压缩，先用同一契约验证注入路径、禁止双压缩，再收缩适配层；不靠版本猜测或追踪内部源码。
5. 在压缩包装内侧通过 Undici dispatcher 路由每一跳 HTTP 请求；保留上游和调用方的 fetch。WS 选用独立的 `proxy-agent`，不修改全局 agent。代理选择保留 Pi 的 `NO_PROXY` 域名、子域和 IPv6 语义，并支持 ProviderEnv 与 npm 配置变量。HTTP 目标使用普通代理转发；PAC 选择 HTTP 代理时使用 CONNECT。
6. 复用 Dependabot 更新入口；在依赖变更和定期检查中对锁定版与声明范围内最新原版运行同一组离线回环测试，安装时匹配 pi-ai 与 coding-agent 版本。定期检查不改锁文件，失败通知维护者，不自动合并。与同版原生 SDK 比较请求和事件，排除桥有意变更的传输字段，避免冻结上游输出快照。

## Risks / Trade-offs

- 重发可能重复推理 → 以迁移前探测用例锁定请求次数，不新增重试层。
- 源码测试掩盖漏打包或加载器差异 → 以无预加载的干净打包安装验收，覆盖原生 ESM 与扩展加载器。
- 包名或发布权限不可用 → 发布前确认；先用本地 tarball 在隔离目录验证两仓，不把临时路径写入发布物。

## Migration Plan

先产出传输包候选并交给 `consume-shared-request-compression` 联测。确认可安装后先发布共享包，再独立升级两端。旧 fork 仍可提供完整能力。回退时固定上一已验证的共享包并重建插件；原版不得退回硬依赖 fork 的入口。发布需另行授权。
