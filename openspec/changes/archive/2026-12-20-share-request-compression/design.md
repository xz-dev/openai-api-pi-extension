## Context

基线 `c76af2d` 直接重导出五个 fork 符号。工作区的临时透传补丁只解决缺失导出，不能作为原版验收结果。`index.ts` 两个流入口都从宿主 `/compat` 获取 `openAIResponsesApi()`，注入 `bridge.fetch`；桥先读 JSON，再决定走 WS 还是 HTTP。现有测试预加载可以遮蔽原版缺失导出。

## Goals / Non-Goals

**Goals:** 让同一个插件包在原版和 fork 上实现同样的上传策略，并让 HTTP 与 WebSocket 发送都支持跨平台环境代理。

**Non-Goals:** 不复制 pi-ai、OpenAI SDK、WS 帧实现或整个 fork 工具目录。不重写现有连接恢复，不保证自动获得被桥替代的原生 WS 调度改进。

## Decisions

1. `@xz-dev/ai-transport` 的源码、测试、ESM 和类型声明由 `xz-dev/pi-extension-utils` 的 `ai-transport` 分支维护。插件安装名不变，`package.json` 与 `package-lock.json` 固定同一完整 Git SHA，不跟踪浮动分支，不依赖本地 workspace、子模块或 registry 发版。独立包避免 pi-ai 反向安装插件及其 peer。
2. 从配对仓的 `packages/ai/src/utils/{request-compression,websocket-compression}.ts` 迁入策略及对应测试，仅从 `event-stream.ts` 提取标签映射和格式化。保留来源和许可。哈希、取消等待只用平台能力及最小必要逻辑，不带入 checkpoint 或事件流模块。沿用动态 zlib 加载、运行时编码可用性、并发探测、凭据隔离和现有重发界限。通用契约测试只维护一份。
3. `src/request-compression.ts` 通过命名空间检查 `createRequestCompressionFetch`、`getRequestCompressionEncoding`、`getWebSocketCompressionPolicy`、`getWebSocketCompressionEncoding`、`transportLabel`。五者完整时整组使用宿主，否则整组使用包；不能把写入响应 WeakMap 的函数与另一实例的读取函数混用。选择发生在发送前，不因运行错误切换实现。即使插件与宿主各安装一份包，完整宿主也只有一份活跃状态。
4. 保留 `stream`、`streamSimple` 对宿主请求构造、转换和事件解析的委托。只在最终 HTTP 发送包装调用方 fetch，WS 由现有 SDK 协商。避免逐字段重建上游请求。若上游增加原生压缩，先用同一契约验证注入路径、禁止双压缩，再收缩适配层；不靠版本猜测或追踪内部源码。
5. 在压缩包装内侧通过 Undici dispatcher 路由每一跳 HTTP 请求；保留上游和调用方的 fetch。WS 选用独立的 `proxy-agent`，不修改全局 agent。代理选择保留 Pi 的 `NO_PROXY` 域名、子域和 IPv6 语义，并支持 ProviderEnv 与 npm 配置变量。HTTP 目标使用普通代理转发；PAC 选择 HTTP 代理时使用 CONNECT。
6. 复用 Dependabot 更新入口；在依赖变更和定期检查中对锁定版与声明范围内最新原版运行同一组离线回环测试，安装时匹配 pi-ai 与 coding-agent 版本。定期检查不改锁文件，失败通知维护者，不自动合并。与同版原生 SDK 比较请求和事件，排除桥有意变更的传输字段，避免冻结上游输出快照。

## Risks / Trade-offs

- 重发可能重复推理 → 以迁移前探测用例锁定请求次数，不新增重试层。
- 源码测试掩盖漏打包或加载器差异 → 以无预加载的干净打包安装验收，覆盖原生 ESM 与扩展加载器。
- Git 依赖不可访问或缺少构建产物 → 验证固定提交可匿名获取、干净安装后可直接加载 ESM 和声明，不依赖开发工具或本地链接。

## Migration Plan

初期在本仓 `packages/transport` 生成候选 tarball，与 `consume-shared-request-compression` 联测。插件提交 `10d112e` 切换为公开 Git 依赖，`986620c` 适配 npm 12，`314c3f2` 将固定代理能力锁定到 `c498c21024873f935fd14c957761672e22d5f471`。后续先验证共享提交，再由消费者独立更新清单和锁文件，运行 `npm ci`、`npm run check` 和回环验证。回退时一起还原兼容的插件代码和依赖锁，不单独降级传输包以免失去固定代理隔离。
