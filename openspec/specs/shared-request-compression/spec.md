# shared-request-compression Specification

## Purpose

让第三方供应商在原版 Pi 和定制宿主上共用无损压缩策略，不要求用户安装特定 fork，同时继续采用当前宿主提供的请求构造和响应解析行为。

## Requirements

### Requirement: 压缩能力可独立消费

传输包 MUST 在不安装 Pi 或插件的环境中提供 HTTP 上传压缩、WS 协商策略和最终编码标签。插件 SHALL 在发送前选择一套完整能力，优先复用兼容宿主。

#### Scenario: 原版或部分导出的宿主
- **WHEN** 宿主缺少全部或部分压缩能力，用户安装正式插件并发送可压缩的 JSON 请求
- **THEN** 插件无需预加载脚本即可完成请求，支持压缩的回环服务端能解码出原始内容，标签反映实际编码

#### Scenario: 宿主已提供完整能力
- **WHEN** 宿主与插件均具备压缩能力，服务端接受首次上传
- **THEN** 仅宿主策略生效，服务端收到一次上传，解压一次即可取得 JSON；失败时不得切换另一套实现重发

### Requirement: 保持压缩协商和重发边界

共享策略 MUST 保持现有编码优先级、拒绝记忆、并发探测和取消语义，按目标及有效凭据隔离进程内状态，不持久化凭据。已编码请求 MUST 不重复编码。

#### Scenario: 服务端拒绝首选编码
- **WHEN** 支持 Zstd 的运行时首次发送，服务端以 415 明确拒绝 Zstd 并接受 gzip
- **THEN** 按 Zstd、gzip 各发送一次，标签报告 gzip；相同作用域后续直接用 gzip，其他凭据不继承拒绝记录

#### Scenario: 探测被取消或限流
- **WHEN** 上传被取消或返回 429
- **THEN** 压缩层传递取消或原响应，不以明文补发，也不触发第二套策略

#### Scenario: WebSocket 协商被拒绝
- **WHEN** 服务端拒绝帧压缩但连接成功
- **THEN** 客户端仍发送正常 JSON 消息，不附 HTTP 内容编码或压缩标签，同作用域重连不再提议被拒绝的扩展

### Requirement: 保留宿主协议改进

插件 MUST 保留当前宿主在两个流入口对请求字段和事件的处理，不因压缩固定旧版协议。

#### Scenario: 升级兼容的宿主
- **WHEN** 同一兼容宿主的原生入口和插件入口处理同一不涉及检查点的输入与事件流
- **THEN** 解码后的协议字段和解析出的文本、工具调用及结束原因一致，除已声明的桥接传输差异外不丢弃宿主新增字段

### Requirement: HTTP 和 WebSocket 支持环境代理

未显式指定固定代理时，传输包 MUST 依目标协议选择 HTTP、HTTPS、SOCKS4/4a/5/5h 或 PAC 代理，并应用大小写环境变量、npm 配置、ProviderEnv 和 `NO_PROXY`；不得修改全局 fetch、agent 或环境变量。压缩仍只应用于实际 HTTP 发送，WS 仍通过 SDK 协商压缩。

#### Scenario: 代理与不代理的本地目标
- **WHEN** 回环代理收到 HTTP、HTTPS 或 WS 请求，`NO_PROXY` 列出另一个目标
- **THEN** 未排除的目标经过代理，排除的目标直连，调用方提供的 fetch 仍参与 HTTP 发送

#### Scenario: 安全目标回退到 HTTP 代理
- **WHEN** 未设置适用的 HTTPS 或 WSS 代理，但已设置 HTTP 代理和通用代理
- **THEN** 优先使用 HTTP 代理并保留其协议；`NO_PROXY` 和 npm 的 `npm_config_noproxy` 同样接受等价的 IPv6 拼写

#### Scenario: PAC 端口、候选与连接截止时间
- **WHEN** PAC 按 WebSocket 目标端口匹配，首个 CONNECT 候选拒绝请求或不应答
- **THEN** 按实际端口求值；拒绝的候选不得收到源站凭据，可在连接预算内尝试备用候选；取消或 10 秒截止时关闭挂起的 HTTP(S) CONNECT 套接字
