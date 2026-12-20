## Why

用户需要让 `openai-api-extension` 单独走指定代理，而不改变 Pi 内置供应商、其他插件或当前终端。现有环境代理选择会继续读取进程变量，系统 `NO_PROXY=*` 可能让请求直接发往网关。

## What Changes

- 在 agent 目录的 `openai-api-extension.yaml` 增加一个可选顶层字符串 `proxy`，例如 `proxy: "socks5h://127.0.0.1:1080"`，不新增文件或环境变量。
- 配置后，插件所有网关请求只使用这个固定代理。忽略进程和供应商环境里的代理地址与排除规则；配置错误或连接失败不得切换到直连。
- 覆盖登录验证、目录刷新、`/provider-info`、Responses HTTP/SSE 与 WS/WSS。删除键后恢复各路径原行为，不影响其他联网功能。
- 不提供逐模型规则、系统代理修改、代理管理命令或凭据持久化副本。

## Capabilities

### New Capabilities
- `plugin-proxy`: 用单个 YAML 键为插件网关流量指定独立且可验证的代理路由。

### Modified Capabilities

## Impact

涉及插件配置解析、`index.ts` 的网关调用、Responses 桥和传输适配、配置说明与本地回环测试。沿用现有元数据校验、压缩、连接隔离和凭据管理契约，不修改 Pi 本体或其他仓库。不要求未配置用户迁移。
