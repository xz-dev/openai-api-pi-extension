# 代理验证记录

环境：Node.js `v26.15.0`（`PATH=/usr/bin:$PATH`）、原版 Pi `0.84.2`。所有网关、代理和 npm registry 均为本机回环服务，临时 agent 目录、配置和缓存位于 `/var/tmp`，只使用测试凭据。

## 3.1 失败、重载和隔离

- `tests/plugin-proxy-isolation.test.ts`：固定代理不可达或返回 HTTP 407 时，登录、刷新、`/provider-info`、`/provider-metadata` 以及 `stream`、`streamSimple` 的 SSE/WS 请求均失败；直连和备用代理各 **0** 次。通知、诊断导出、日志和流错误均不含代理 URL、用户名、密码或 Basic 凭据。
- 同一会话依次重载代理 A、代理 B、删除 `proxy`。三条路由各建立 **1** 个 WS 隧道、处理 **2** 次请求，未复用前一条路由的连接。独立 `fetch` 与 Pi 内置 OpenAI 供应商仍直连；`/provider-metadata check` 调用真实 npm，经原环境代理访问回环 registry，两个包各查询一次，专属代理未收到包管理请求。环境变量、全局 `fetch` 和 agent 设置文件均保持不变。

## 3.3 原版 Pi 与回归检查

使用仓库安装的 `node_modules/@earendil-works/pi-coding-agent/dist/cli.js`，以 `--mode rpc --no-session --no-extensions -e <仓库>/index.ts -e <临时探针>` 启动。临时探针在 `session_start` 经原版模型注册表执行 `refresh` 和 `complete`（SSE），不直接调用插件实现。两次启动使用不同的临时 agent 目录、冲突的环境代理和 `NO_PROXY=*`：

| 配置 | `/v1/models` | `/v1/responses` | 固定代理 | 备用代理 | 直连 |
|---|---|---|---:|---:|---:|
| 显式 `proxy` | 刷新并发布模型 | 返回预期文本 | 2 | 0 | 0 |
| 省略 `proxy` | 刷新并发布模型 | 返回预期文本 | 0 | 0 | 2 |

两次 Pi 进程均以状态 `0` 退出。

- 传输及生命周期测试：`node --test tests/request-compression*.test.ts tests/websocket-transport.test.ts tests/transport-owner.test.ts tests/transport-options.test.ts tests/plugin-proxy-isolation.test.ts tests/provider-lifecycle.test.ts`，**173 通过，0 失败**。
- `npm run check` 单独重跑：**741 通过，7 跳过，0 失败**。首次与定向测试并行运行时，一项既有目录降级测试失败；定向测试和单独重跑均未复现。
- `openspec validate add-plugin-proxy --strict`：通过。
