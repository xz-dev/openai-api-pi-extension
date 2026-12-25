import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { WebSocketServer } from "ws";
import extension, { type createOpenAIApiProvider, type GatewayModel } from "../index.ts";
import { OUTPUT_PREFIX } from "../src/notification.ts";
import { closeResponsesWebSockets } from "../src/responses-websocket-fetch.ts";
import { conflictingProxyEnv, listen, startHttpProxy } from "./fixtures/transport/loopback-proxy.ts";

const key = "fixture-gateway-key";
const providerId = "openai-api-extension";
const configName = `${providerId}.yaml`;
const commandPath = (notice: string) => notice.slice(OUTPUT_PREFIX.length + 1);
const context = { messages: [{ role: "user" as const, content: "loopback only", timestamp: 1 }] };

function model(baseUrl: string): GatewayModel {
  return {
    provider: providerId, id: "proxy-test-model", name: "Proxy test model", api: "openai-responses", baseUrl,
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 8192,
  };
}

function responseEvents(id: string) {
  const message = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }] };
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: message },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id, status: "completed", output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

function sendSse(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of responseEvents("resp_http")) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
}

async function agent(t: TestContext, env: NodeJS.ProcessEnv) {
  const dir = await mkdtemp(join(tmpdir(), "plugin-proxy-isolation-"));
  const before = process.env;
  process.env = { ...before, ...env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "0" };
  t.after(async () => {
    process.env = before;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function load(dir: string, baseUrl: string, proxy?: string) {
  await writeFile(join(dir, configName), proxy === undefined ? 'chain: ["@self"]\n' : `proxy: ${JSON.stringify(proxy)}\nchain: ["@self"]\n`);
  let provider: ReturnType<typeof createOpenAIApiProvider> | undefined;
  const notices: string[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
  await extension({
    on() {}, registerCommand(name: string, command: { handler: (args: string, ctx: never) => Promise<void> }) { commands.set(name, command); },
    registerProvider(value: typeof provider) { provider = value; },
  } as never);
  assert.ok(provider);
  const ctx = {
    hasUI: true, mode: "rpc", cwd: dir, isProjectTrusted: () => false,
    ui: { notify: (message: string) => notices.push(message) },
    sessionManager: { getSessionId: () => "proxy-isolation" },
    modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: key, baseUrl } }) },
  };
  return { provider, notices, runCommand: (name: string, args = "") => commands.get(name)!.handler(args, ctx as never) };
}

for (const refusal of ["unreachable", "407"] as const) {
  test(`fixed ${refusal} proxy never sends discovery or either stream directly or via the backup`, { timeout: 45_000 }, async (t) => {
    const backup = await startHttpProxy();
    t.after(backup.close);
    const requests: string[] = [];
    const originServer = createServer((request, response) => {
      requests.push(request.url!);
      if (request.method === "POST") sendSse(response);
      else response.end(JSON.stringify({ data: [{ id: "direct-model" }] }));
    });
    originServer.on("upgrade", (request, socket) => {
      requests.push(request.url!);
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
    });
    const origin = await listen(originServer);
    t.after(origin.close);
    const dir = await agent(t, conflictingProxyEnv(backup.url));
    const proxyHits: string[] = [];
    const proxyServer = createServer((request, response) => {
      proxyHits.push(request.method!);
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="loopback"', "content-type": "text/plain" });
      response.end(`${fixed.href} ${request.headers["proxy-authorization"]}`);
    });
    proxyServer.on("connect", (_request, socket) => {
      proxyHits.push("CONNECT");
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="loopback"\r\nContent-Length: 0\r\n\r\n');
    });
    // Keep the port reserved: a parallel fixture can otherwise inherit the failed proxy's POSTs.
    if (refusal === "unreachable") proxyServer.prependListener("connection", (socket) => socket.destroy());
    const proxy = await listen(proxyServer);
    t.after(proxy.close);
    const fixed = new URL(proxy.url);
    fixed.username = "fixture-proxy-user";
    fixed.password = "fixture-password";
    const basic = Buffer.from(`${fixed.username}:${fixed.password}`).toString("base64");
    const assertSafe = (message: string) => {
      assert.ok(message);
      for (const secret of [fixed.href, fixed.username, fixed.password, basic]) assert.ok(!message.includes(secret));
    };
    const logged: string[] = [];
    t.mock.method(console, "error", (message: string) => { logged.push(message); });
    const baseUrl = `${origin.url}/v1`;
    const { provider, notices, runCommand } = await load(dir, baseUrl, fixed.href);
    const answers = [baseUrl, key];
    await assert.rejects(provider.auth.apiKey!.login({
      prompt: async () => answers.shift()!, notify: ({ message }) => notices.push(message), signal: AbortSignal.timeout(5000),
    }), (error: Error) => { assertSafe(error.message); if (error.cause instanceof Error) assertSafe(error.cause.message); return true; });
    await assert.rejects(provider.refreshModels!({
      credential: { type: "api_key", key, env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
      signal: AbortSignal.timeout(5000), allowNetwork: true, publish: async () => assert.fail("failed catalog must not publish"),
    } as never), (error: Error) => { assertSafe(error.message); return true; });
    await runCommand("provider-info");
    assert.match(notices.at(-1) ?? "", /Connection: ✗ failed/);
    await runCommand("provider-metadata");
    const exportFile = commandPath(notices.at(-1)!);
    assert.match(exportFile, /metadata-compile\.txt$/);
    t.after(() => rm(join(exportFile, ".."), { recursive: true, force: true }));
    const diagnostics = await readFile(exportFile, "utf8");
    assert.match(diagnostics, /provider-metadata/);
    assertSafe(diagnostics);
    for (const stream of [provider.stream, provider.streamSimple]) {
      for (const transport of ["sse", "websocket"] as const) {
        const output = await stream(model(baseUrl), context, {
          // A transient refusal can consume three waits (up to 8.5 seconds).
          apiKey: key, env: conflictingProxyEnv(backup.url), transport, signal: AbortSignal.timeout(10_500), maxRetries: 0,
        }).result();
        assert.equal(output.stopReason, "error", output.errorMessage);
        assertSafe(output.errorMessage ?? "");
      }
    }
    for (const message of [...notices, ...logged]) assertSafe(message);
    assert.deepEqual(requests, [], "reachable direct gateway never received a request");
    assert.deepEqual(backup.forwarded, []);
    assert.deepEqual(backup.tunnels, []);
    if (refusal === "407") {
      assert.equal(proxyHits.filter((method) => method === "GET").length, 4);
      assert.equal(proxyHits.filter((method) => method === "CONNECT").length, 2);
      const posts = proxyHits.filter((method) => method === "POST").length;
      assert.ok(posts >= 2 && posts <= 4, "each SSE entry allows at most one compression probe resend on the same proxy");
    } else assert.deepEqual(proxyHits, []);
  });
}

test("reload switches cached WS from A to B and restores environment routing without changing other traffic", { timeout: 15_000 }, async (t) => {
  const a = await startHttpProxy();
  const b = await startHttpProxy();
  const fallback = await startHttpProxy();
  for (const proxy of [a, b, fallback]) t.after(proxy.close);
  const packagePaths: string[] = [];
  const registry = await listen(createServer((request, response) => {
    packagePaths.push(decodeURIComponent(request.url!));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ "dist-tags": { latest: "99.0.0" }, versions: { "99.0.0": { version: "99.0.0" } } }));
  }));
  t.after(registry.close);
  const otherRequests: string[] = [];
  const originServer = createServer((request, response) => {
    otherRequests.push(request.url!);
    if (request.method === "POST") sendSse(response);
    else response.end("unrelated fetch");
  });
  const ws = new WebSocketServer({ server: originServer });
  const wsFrames: number[] = [];
  ws.on("connection", (socket) => {
    const connection = wsFrames.push(0) - 1;
    socket.on("message", () => {
      const turn = ++wsFrames[connection];
      for (const event of responseEvents(`resp_ws_${connection}_${turn}`)) socket.send(JSON.stringify(event));
    });
  });
  const origin = await listen(originServer);
  t.after(async () => {
    closeResponsesWebSockets();
    await origin.close();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
  });
  const dir = await agent(t, { ...conflictingProxyEnv(fallback.url), NO_PROXY: "never.invalid", no_proxy: "never.invalid",
    npm_config_no_proxy: "never.invalid", npm_config_noproxy: "never.invalid", npm_config_registry: registry.url,
    npm_config_update_notifier: "false",
  });
  process.env.npm_config_userconfig = join(dir, "user.npmrc");
  process.env.npm_config_globalconfig = join(dir, "global.npmrc");
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  const settingsFile = join(dir, "settings.json");
  const settings = '{"transport":"sse"}\n';
  await writeFile(settingsFile, settings);
  const baseUrl = `${origin.url}/v1`;
  const options = { apiKey: key, transport: "websocket-cached" as const, sessionId: "same-session" };
  for (const proxy of [a, b, undefined]) {
    const extension = await load(dir, baseUrl, proxy?.url);
    for (const stream of [extension.provider.stream, extension.provider.streamSimple]) {
      const output = await stream(model(baseUrl), context, options).result();
      assert.equal(output.stopReason, "stop", output.errorMessage);
    }
    if (proxy === a) {
      assert.equal(await (await fetch(`${origin.url}/unrelated`)).text(), "unrelated fetch");
      const output = await openAIResponsesApi().streamSimple({ ...model(baseUrl), provider: "openai" }, context, {
        apiKey: key, transport: "sse",
      }).result();
      assert.equal(output.stopReason, "stop", output.errorMessage);
      await extension.runCommand("provider-metadata", "check");
      assert.deepEqual(packagePaths.sort(), ["/@opencode-ai/models", "/modelparams"]);
    }
  }
  assert.deepEqual(wsFrames, [2, 2, 2], "each route has its own reused socket, never the previous route's socket");
  for (const proxy of [a, b, fallback]) assert.deepEqual(proxy.tunnels, [new URL(origin.url).host]);
  assert.deepEqual(a.forwarded, []);
  assert.deepEqual(b.forwarded, []);
  assert.deepEqual(fallback.forwarded.map(({ url }) => decodeURIComponent(url)).sort(), [
    `${registry.url}/@opencode-ai/models`, `${registry.url}/modelparams`,
  ]);
  assert.deepEqual(otherRequests, ["/unrelated", "/v1/responses"]);
  assert.deepEqual({ ...process.env }, savedEnv);
  assert.equal(globalThis.fetch, savedFetch);
  assert.equal(await readFile(settingsFile, "utf8"), settings);
});
