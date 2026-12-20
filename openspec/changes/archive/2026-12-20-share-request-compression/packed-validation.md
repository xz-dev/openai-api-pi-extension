# 本地打包联测

`share-request-compression` 3.2；配对结果：Pi 的 `consume-shared-request-compression` 3.1。2026-12-16，在 Linux x64、Node 22.23.2、npm 11.21.3 上执行。安装和构建只在 `/var/tmp/shared-packed-matrix.3XBzAx`；回环另用只有 `lo` 的网络命名空间，无预加载、全局链接、真实凭据或外网推理。

## 输入

- 各行新插件为同一个 `/var/tmp/share-request-compression-plugin.Cxsh0J/openai-api-pi-extension-0.2.0.tgz`，SRI `sha512-b80vuOkOykJp4C586y3zffVLh8OfCsBsuf/Pw2LR0t7xIdEhWoaT+PatiCzyqMlIY+n1jxNnbESHYShUJle+mg==`。
- 传输包为 `/var/tmp/ai-transport-cancel-pack.2Qq1by/xz-dev-ai-transport-0.1.0.tgz`，SHA-512（十六进制）`a57a18567434d4fba025b62a956ff4b6c0ef5f9c86e44112db23746a976982c33e861990b4ff915706348d308b52b1e349572cabbcfb1819bdd5d88417e7280c`。未使用 Pi 工作树里被忽略的旧安装。
- 原版 `@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent` 均为 npm `1.10.0`。旧完整 fork 为 `git archive 072847a42b0e8e7dc15df923e8874a4eeb6a5792` 的本地打包 `1.8.0`。新 fork 来自同一归档，仅叠加 worktree 的三个共享策略源文件及兼容测试；用 npm 解析指定 tarball 并重新构建、打包 `1.8.0`。旧插件从 `git archive c76af2de8e7839b0899cd1f89765ff3e7cb00062` 打包 `0.2.0`，SRI `sha512-4OIJOH3BvOLGsNmPAnS+bsRqXkmAXrcoh3twvKCzBYIp7/tg57sXRWECpUZKumgIQfjSkuI7MyeUg5sKz5p7tA==`。
- `old-packs/manifest.json` 与 `new-packs/manifest.json` 留存全部产物 SRI。每个消费者均以 `npm install --ignore-scripts --omit=dev` 安装，锁文件断言无第二份 pi-ai、宿主或传输包；独立传输包没有 Pi，独立 SDK 没有插件或 coding-agent，独立 CLI 没有插件。

## 结果

| 加载器 / 插件 | HTTP 首次成功：上传 / 标签 | 415 阶段：上传 / 标签 | 同作用域再次发送 / 标签 | 所选策略探测回调：同作用域 / 另一凭据 | WS：请求帧 / 标签 |
| --- | --- | --- | --- | --- | --- | --- |
| 原版 1.10.0 / 新插件 | 1×zstd / `SSE Zstd` | zstd → gzip / `SSE gzip` | 1×gzip / `SSE gzip` | 0 / 1（zstd） | 1×`permessage-deflate` / `WS/full DEFLATE` |
| 旧完整 fork 1.8.0 / 新插件 | 同上 | 同上 | 同上 | 同上 | 同上 |
| 新 fork 1.8.0 / 新插件 | 同上 | 同上 | 同上 | 同上 | 同上 |
| 新 fork 1.8.0 / 旧插件 | 同上 | 同上 | 同上 | 同上 | 同上 |

使用每个实际安装的 coding-agent 的 `discoverAndLoadExtensions`，按 tarball 清单加载入口，调用注册的供应商。HTTP 收到一次解压即可解析且与 SDK `onPayload` 生成的完整 JSON 相等；WS 协商 `permessage-deflate`，单个数据消息解包后 JSON 相等，没有 HTTP `Content-Encoding`。插件未注册 `onProbe`：415 阶段的探测以线上请求计数；之后以公开包装器直接计数（原版选择独立包，完整 fork 选择宿主），确认共享作用域。双重 zstd 的负例走同一个单次解压检查，收到 400 而非推理成功。

无插件：独立传输包五项导出可调用；首次 zstd 1 次、探测 1 次，最终 `SSE Zstd`。独立 SDK 首次 zstd 1 次、`SSE try Zstd` → `SSE Zstd`；拒绝后同作用域 gzip 无探测，另一凭据 zstd 探测 1 次；注入 fetch 见原始 JSON、上传 1 次且无内容编码，标签 `SSE`。打包 Pi CLI 以 `--offline --no-extensions --no-session --no-tools --mode json --print` 实际发送，1 次 zstd；一次解压得到完整提示及 Pi 输入来源标记，最终消息 `matrix-ok`。未执行 Bun 单文件二进制测试。

## 复跑

两份 Pi 归档都执行 `npm ci --ignore-scripts`、`npm run build:offline`（使用 worktree 中已水合、构建会校验的模型数据），然后用仓库 `scripts/package-artifacts.mjs` 的 `produceArtifactSet({ build: false, ... })` 打包。仅新归档先执行 `npm install --workspace packages/ai --save-prod --package-lock-only --ignore-scripts "$transport_tgz"`，打包时把 scratch 的依赖临时改为精确 `0.1.0`，不生成伪造的 registry 锁。消费者以 tarball 设置直接依赖，并使用 npm `overrides` 让各个 `@earendil-works/*` 包及新传输包解析至对应 tarball。原版用 npm 的版本精确锁定同代宿主包。

每个消费者单独执行，`MODE` 为 `transport`、`sdk`、`host`、`stock`、`old`、`new` 或 `legacy`；日志为 scratch 的 `<mode>-matrix.log`：

```sh
cp /path/to/openai-api-pi-extension/tests/packed-compression-matrix.mjs .
unshare --user --map-root-user --net sh -c \
  'ip link set lo up && exec node packed-compression-matrix.mjs "$1"' sh "$MODE"
```

图索引仅作导航：插件索引为 2026-10-26 快速索引，测试排除、桥接文件未验证；直接核对 `index.ts:755,771` → `src/responses-websocket-fetch.ts:525` → `src/request-compression.ts`。Pi 的 2026-12-15T13:18:32Z 索引指向基线三个 helper，仍有未解析的 `Map.get`/`getBuiltinModule`；验证依据是本地 worktree 的薄重导出、供应商调用和兼容测试，不是图的完整性声明。

## 早期 registry 方案（已由 Git SHA 取代）

以下是当时的候选审计与预案，不是当前安装、发布或回退步骤。最终分发方式见 [设计中的迁移计划](design.md#migration-plan)。

已解包检查上述两个候选（`publication-audit.log`）：`@xz-dev/ai-transport@0.1.0` 包含 ESM 和对应 `.d.ts`，无运行依赖或 Pi peer。`openai-api-pi-extension@0.2.0` 保留安装名和 `./index.ts` 加载入口，依赖 `@xz-dev/ai-transport@^0.1.0`；两个宿主 peer 均为 `^0.84.2 || ^1.0.0`。`0.84.2`、`1.8.0`、`1.10.0` 均满足声明范围。两个 tarball 的依赖声明无 `file:`、`workspace:` 或其他本地路径，没有 bundled dependencies、内嵌 `node_modules` 或 `pi-ai`；插件中的 pi-ai 仅为 peer。工作区开发链接不是发布内容。

公开 npm 的精确版本查询均返回 E404（`transport-registry-view.log`、`plugin-registry-view.log`）；这不是包名所有权或发布权限的证明。先由授权发布者确认命名空间和权限，取得单独的发布批准；先发布独立传输包并验证 registry 的 `dist.integrity`、强制无本地覆盖安装和实际回环，再独立发布插件或升级 Pi。Pi 必须在共享包真的可安装后生成 registry 根锁和安装器锁、运行干净打包验收；本地覆盖绝不解除其合并阻塞。

共享包可安装后、消费者正式发布前，用经审查并核对摘要的插件 tarball 测试；消费者发布后将 `PLUGIN` 改为 registry 版本重跑。每组在新的空目录运行，不使用 `overrides`、本地共享包、工作区安装或全局链接：

```sh
# 独立传输包（无 Pi）
mkdir transport-clean && cd transport-clean
npm init -y
npm install --registry=https://registry.npmjs.org --save-exact --ignore-scripts --omit=dev @xz-dev/ai-transport@0.1.0
rm -rf node_modules
npm ci --ignore-scripts --omit=dev
npm ls --all
cd ..

# 原版 Pi 消费者；本地 tarball 仅作为还未发布的插件自身输入
mkdir plugin-clean && cd plugin-clean
npm init -y
PLUGIN=/absolute/path/to/verified/openai-api-pi-extension-0.2.0.tgz
# 发布后：PLUGIN=openai-api-pi-extension@0.2.0
npm install --registry=https://registry.npmjs.org --save-exact --ignore-scripts --omit=dev \
  @xz-dev/ai-transport@0.1.0 @earendil-works/pi-ai@1.10.0 @earendil-works/pi-coding-agent@1.10.0 "$PLUGIN"
rm -rf node_modules
npm ci --ignore-scripts --omit=dev
npm ls @xz-dev/ai-transport @earendil-works/pi-ai @earendil-works/pi-coding-agent openai-api-pi-extension --all
```

回退：未来升级失败时，回退到本次验证的共享包 `0.1.0` 与支持原版的插件 `0.2.0` 产物（用上面记录的摘要识别本地候选），重新锁定并打包，不退回硬依赖 fork 的旧插件。首次切换前没有上一版经验证的共享包；若首次部署需回退，原版停用插件，不能安装 `c76af2d`；已使用旧完整 fork 的环境可回到 Pi `072847a42b0e8e7dc15df923e8874a4eeb6a5792` 和旧插件 `c76af2de8e7839b0899cd1f89765ff3e7cb00062`，Pi 上同时还原工具、清单和两份锁文件。无自动发布、推送或合并。

## 环境代理补充验证

- Linux 实装 Node 22.19.0 通过共享包 63 项测试，包含 HTTP(S) 转发、CONNECT、SOCKS5、PAC、`NO_PROXY` 和大小写环境变量。Linux、macOS 与 Windows 的 CI 都运行共享包和 scoped HTTP/WS/WSS 集成检查；未在本地运行 macOS 或 Windows。
- Node 22.23.5 以新 tarball 和 `npm install --ignore-scripts --omit=dev` 安装原版 Pi `1.10.0`：无预加载的打包矩阵通过，保留首次压缩、415 降级、相同作用域复用及 WS 协商。原版 `0.84.2` 和 `1.10.0` 各以 tarball 内容运行 3 项代理集成测试，均通过；`0.84.2` 的同一份严格打包矩阵因 coding-agent 附带的 npm shrinkwrap 安装了第二份同版本 pi-ai，在检查包数量时停止。
- 原生 Pi 接口不在本变更修改。配对接入点是 `packages/ai/src/api/openai-responses.ts` 的 `createClient`（现仅传 `fetch`）和 `packages/ai/src/api/openai-responses-websocket.ts` 的 `WebSocketWithProxy`（现映射到 `http:`/`https:` 并拒绝 SOCKS/PAC）。后续可在单层压缩包装**内侧**接入 `createEnvironmentProxyFetch(fetch, env)`，并按实际 `ws:`/`wss:` URL 解析 agent；不要把注入的桥 fetch 预压缩。
