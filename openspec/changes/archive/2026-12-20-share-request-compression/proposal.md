## Why

原版 Pi 缺少 fork 的压缩导出，插件在加载或首次发送时失败。仅透传 fetch 虽能恢复连接，却无法让原版用户获得相同优化；复制供应商实现又会错过 pi-ai 的持续改进。

## What Changes

- 插件按完整 Git 提交 SHA 引用独立、无 Pi 依赖的 `@xz-dev/ai-transport`，包含 HTTP 上传压缩、WS 协商策略、编码标签和跨平台环境代理。
- 第三方 Responses 请求在原版上使用该包；宿主提供完整兼容能力时优先复用宿主，避免两套状态和重复发送。
- 继续使用当前宿主的 pi-ai 构造请求、解析事件；用真实安装和依赖更新测试发现上游行为变化。
- 配对变更：xz-dev/pi 的 `consume-shared-request-compression`。原版支持不以 fork 发版为前提。

## Capabilities

### New Capabilities
- `shared-request-compression`: 无宿主依赖的压缩和环境代理策略及第三方请求在两种宿主上的传输一致性。

### Modified Capabilities

## Impact

涉及 `xz-dev/pi-extension-utils` 的 `ai-transport` 分支、插件依赖及锁文件、`src/request-compression.ts`、Responses 桥、测试预加载和文档。保留现有插件安装名和配置；不迁移连接池、检查点、供应商协议或模型元数据。
