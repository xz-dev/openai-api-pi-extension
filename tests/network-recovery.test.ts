import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { WebSocketServer } from "ws";
import { createNetworkRecoveryBudget, isOutputStateEvent } from "../src/network-recovery.ts";
import { closeResponsesWebSockets } from "../src/responses-websocket-fetch.ts";
import { host } from "./fixtures/response-replay-host.ts";
import { readJsonBody } from "./fixtures/wire-decode.ts";

// Intercept only this file's provider import so stock Pi can advertise the
// recovery hooks under test without changing the installed host package.
const source = new URL("../index.ts", import.meta.url).href;
const fixture = new URL("./fixtures/response-replay-host.ts", import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "@earendil-works/pi-ai/compat" && context.parentURL === source) return { url: fixture, shortCircuit: true };
  return next(specifier, context);
} });
const { createOpenAIApiProvider } = await import("../index.ts");
hook.deregister();

function resetHost(delay: (baseMs: number, maxMs: number) => number = () => 0) {
  host.capability = undefined;
  host.calls = [];
  host.networkRetryCalls = [];
  host.networkRetryDelay = delay;
}

function message(id: string, text: string) {
  return { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }] };
}

function responseEvents(id: string, text: string) {
  const item = message(id, text);
  return [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map((event, sequence_number) => ({ ...event, sequence_number }));
}

function writeSse(response: import("node:http").ServerResponse, events: unknown[]) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
}

function completeWs(socket: import("ws").WebSocket, id: string, text = "ok") {
  for (const event of responseEvents(id, text)) socket.send(JSON.stringify(event));
}

async function wireServer(t: import("node:test").TestContext, handlers: {
  post?: (body: Record<string, unknown>, response: import("node:http").ServerResponse, request: import("node:http").IncomingMessage) => void;
  get?: (url: URL, response: import("node:http").ServerResponse, request: import("node:http").IncomingMessage) => void;
  ws?: (body: Record<string, unknown>, socket: import("ws").WebSocket) => void;
}) {
  const posts: Array<Record<string, unknown>> = [];
  const gets: URL[] = [];
  const wsFrames: Array<Record<string, unknown>> = [];
  const sockets = new Set<import("ws").WebSocket>();
  const http = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "POST" && url.pathname === "/v1/responses") {
      const body = await readJsonBody(request) as Record<string, unknown>;
      posts.push(body);
      handlers.post?.(body, response, request);
      return;
    }
    if (request.method === "GET" && /^\/v1\/responses\/[^/]+$/.test(url.pathname)) {
      gets.push(url);
      handlers.get?.(url, response, request);
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const body = JSON.parse(String(raw)) as Record<string, unknown>;
      wsFrames.push(body);
      handlers.ws?.(body, socket);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    closeResponsesWebSockets();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => (http as Server).close(() => resolve()));
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  return { posts, gets, wsFrames, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

function model(baseUrl: string) {
  return {
    id: "mock-recovery", name: "Mock", provider: "openai-api-extension", api: "openai-responses" as const,
    baseUrl, reasoning: true, input: ["text"] as ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
  };
}

const context = { messages: [{ role: "user" as const, content: "one", timestamp: 1 }] };
const methods = ["stream", "streamSimple"] as const;
const transports = ["sse", "websocket", "websocket-cached", "auto"] as const;

for (const method of methods) for (const transport of transports) {
  test(`${method}/${transport}: pre-output transient loss permits one fresh create`, { timeout: 5_000 }, async (t) => {
    resetHost();
    let socketCreates = 0;
    let postCreates = 0;
    const server = await wireServer(t, {
      post: (_body, response, request) => {
        postCreates++;
        if (postCreates === 1) request.socket.destroy();
        else writeSse(response, responseEvents("resp_sse_recovered", "ok"));
      },
      ws: (_body, socket) => {
        socketCreates++;
        if (socketCreates === 1) socket.terminate();
        else completeWs(socket, "resp_ws_recovered");
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport, sessionId: `recover-${method}-${transport}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500,
    }).result();
    assert.equal(output.stopReason, "stop", output.errorMessage);
    assert.equal(output.content[0]?.type, "text");
    assert.deepEqual(host.networkRetryCalls, [{ baseMs: 1000, maxMs: 1500 }]);
    if (transport === "sse") {
      assert.equal(server.posts.length, 2);
      assert.equal(server.wsFrames.length, 0);
    } else {
      assert.equal(server.wsFrames.length, 2);
      assert.equal(server.posts.length, 0);
    }
  });
}

for (const method of methods) {
  test(`${method}: pre-output transient recovery exhausts after initial plus three paid waits`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const server = await wireServer(t, {
      ws: (_body, socket) => socket.terminate(),
      post: (_body, response) => writeSse(response, responseEvents("resp_unexpected_fallback", "fallback")),
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "websocket", sessionId: `exhaust-${method}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500,
    }).result();
    assert.equal(output.stopReason, "error");
    assert.match(output.errorMessage ?? "", /after 4 transport attempts/);
    assert.equal(server.wsFrames.length, 4);
    assert.equal(server.posts.length, 0);
    assert.deepEqual(host.networkRetryCalls, [
      { baseMs: 1000, maxMs: 1500 },
      { baseMs: 2000, maxMs: 2500 },
      { baseMs: 4000, maxMs: 4500 },
    ]);
    const diagnostic = output.diagnostics?.find((entry) => entry.type === "provider_network_recovery_exhausted");
    assert.equal((diagnostic?.details as { recoveryAttempts?: number } | undefined)?.recoveryAttempts, 3);
  });

  test(`${method}: aborting a recovery wait cancels without another create`, { timeout: 5_000 }, async (t) => {
    const controller = new AbortController();
    resetHost(() => { controller.abort(); return 0; });
    const server = await wireServer(t, {
      ws: (_body, socket) => socket.terminate(),
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "websocket", sessionId: `abort-${method}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500, signal: controller.signal,
    }).result();
    assert.equal(output.stopReason, "aborted");
    assert.equal(server.wsFrames.length, 1);
    assert.equal(host.networkRetryCalls.length, 1);
  });
}

for (const method of methods) test(`${method}/sse: proxy CONNECT 403 is not a network retry`, async (t) => {
  resetHost();
  let tunnels = 0;
  const proxy = createServer();
  proxy.on("connect", (_request, socket) => {
    tunnels++;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const output = await createOpenAIApiProvider()[method](model("https://127.0.0.1:443/v1"), context, {
    apiKey: "recovery-key", transport: "sse", maxRetries: 0,
    env: { HTTPS_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: "" },
  }).result();
  assert.equal(tunnels, 1);
  assert.equal(host.networkRetryCalls.length, 0);
  assert.equal(output.stopReason, "error");
});

for (const method of methods) test(`${method}/sse: nested error metadata does not terminate a response`, async (t) => {
  resetHost();
  const server = await wireServer(t, {
    post: (_body, response) => {
      if (server.posts.length > 1) return writeSse(response, responseEvents("resp_recovered", "ok"));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ type: "response.created", sequence_number: 0,
        response: { id: "resp_lost", status: "in_progress", metadata: { type: "error" } } })}\n\n`);
    },
  });
  const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
    apiKey: "recovery-key", transport: "sse", maxRetries: 0,
  }).result();
  assert.equal(server.posts.length, 2);
  assert.equal(host.networkRetryCalls.length, 1);
  assert.equal(output.stopReason, "stop", output.errorMessage);
});

for (const method of methods) for (const split of [false, true, "multiline"] as const) {
  test(`${method}/sse: a long terminal error before EOF is not a lost stream (split=${split})`, async (t) => {
    resetHost();
    const server = await wireServer(t, {
      post: (_body, response) => {
        if (server.posts.length > 1) return writeSse(response, responseEvents("resp_extra", "unexpected"));
        const frame = `data: ${JSON.stringify({ type: "error", code: "invalid_request_error", message: `denied ${"x".repeat(2048)}`, sequence_number: 0 })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (!split) return void response.end(frame);
        if (split === "multiline") return void response.end(frame.replace('"type":', '"type":\ndata: '));
        response.write(frame.slice(0, 16));
        setImmediate(() => response.end(frame.slice(16)));
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "sse", maxRetries: 0,
    }).result();
    assert.equal(server.posts.length, 1);
    assert.equal(host.networkRetryCalls.length, 0);
    assert.equal(output.stopReason, "error");
    assert.match(output.errorMessage ?? "", /denied|invalid_request_error/);
  });
}

for (const method of methods) for (const [status, type] of [[400, "invalid_request_error"], [401, "authentication_error"], [403, "permission_error"], [500, "server_error"], [503, "server_error"]] as const) {
  test(`${method}/sse: explicit HTTP ${status} never regenerates or pays network recovery`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const server = await wireServer(t, {
      post: (_body, response) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: status === 400
          ? { type, param: "input", message: "unsupported content encoding in data URL" }
          : { type, message: `HTTP ${status}` } }));
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "sse", sessionId: `explicit-${method}-${status}`, maxRetries: 0,
      responseCheckpointExclude: ["*"],
    }).result();
    assert.equal(output.stopReason, "error");
    if (status === 400) assert.match(output.errorMessage ?? "", /data URL/);
    assert.equal(server.posts.length, 1);
    assert.equal(host.networkRetryCalls.length, 0);
  });
}

for (const method of methods) {
  test(`${method}/websocket: application authentication failure never regenerates or pays network recovery`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const server = await wireServer(t, {
      ws: (_body, socket) => socket.send(JSON.stringify({
        type: "error", sequence_number: 0,
        error: { type: "authentication_error", code: "invalid_api_key", message: "bad key" },
      }), () => socket.close(1008, "auth")),
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "websocket", sessionId: `auth-${method}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500,
    }).result();
    assert.equal(output.stopReason, "error");
    assert.equal(server.wsFrames.length, 1);
    assert.equal(host.networkRetryCalls.length, 0);
  });
}

for (const method of methods) for (const transport of transports) {
  test(`${method}/${transport}: output state makes a transient loss terminal without fresh create`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const partial = responseEvents("resp_partial", "partial").slice(0, 3);
    const server = await wireServer(t, {
      post: (_body, response, request) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of partial.slice(0, -1)) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.write(`data: ${JSON.stringify(partial.at(-1))}\n\n`, () => request.socket.destroy());
      },
      ws: (_body, socket) => {
        for (const event of partial.slice(0, -1)) socket.send(JSON.stringify(event));
        socket.send(JSON.stringify(partial.at(-1)), () => socket.terminate());
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport, sessionId: `partial-${method}-${transport}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500,
    }).result();
    assert.equal(output.stopReason, "error");
    assert.match(output.errorMessage ?? "", /partial output\. Automatic replay stopped/);
    assert.equal(transport === "sse" ? server.posts.length : server.wsFrames.length, 1);
    assert.equal(host.networkRetryCalls.length, 0, "output state never pays for a fresh generation");
    assert.ok(output.diagnostics?.some((entry) => entry.type === "provider_response_no_regeneration"));
  });
}

for (const method of methods) {
  test(`${method}: explicit SSE background output reattaches the same response, never a fresh POST`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const api = openAIResponsesApi();
    const canReplay = "supportsBackgroundResponseReplay" in api && api.supportsBackgroundResponseReplay === true;
    host.capability = canReplay;
    const all = responseEvents("resp_background", "ok");
    const server = await wireServer(t, {
      post: (body, response, request) => {
        assert.equal(body.background, true);
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of all.slice(0, 2)) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.write(`data: ${JSON.stringify(all[2])}\n\n`, () => request.socket.destroy());
      },
      get: (url, response) => {
        assert.equal(url.pathname, "/v1/responses/resp_background");
        assert.equal(url.searchParams.get("stream"), "true");
        assert.equal(url.searchParams.get("starting_after"), "2");
        if (server.gets.length === 1) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end();
        } else writeSse(response, all.slice(3));
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "sse", sessionId: `background-${method}`, maxRetries: 0,
      responseCheckpointExclude: ["*"],
      onPayload: (payload: unknown) => ({ ...(payload as Record<string, unknown>), background: true, store: true }),
    }).result();
    if (!canReplay) {
      assert.equal(output.stopReason, "error");
      assert.equal(server.posts.length, 1);
      assert.equal(server.gets.length, 0);
      assert.equal(host.networkRetryCalls.length, 0);
      return;
    }
    assert.equal(output.stopReason, "stop", output.errorMessage);
    assert.equal(server.posts.length, 1, "reattachment is a GET on the original response id");
    assert.equal(server.gets.length, 2, "the first empty reattachment is retried once within the same budget");
    assert.equal(host.networkRetryCalls.length, 2);
    assert.deepEqual(host.networkRetryCalls.map((call) => [call.baseMs, call.maxMs]), [[1000, 1500], [2000, 2500]]);
  });
}

test("plugin fallback jitter uses 1/2/4 second bases bounded by 500 ms", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"], now: 0 });
  context.mock.method(Math, "random", () => 0.999999);
  const budget = createNetworkRecoveryBudget(undefined);
  const wait = async (expectedMs: number) => {
    const pending = budget.beforeRetry();
    let settled = false;
    void pending.then(() => { settled = true; });
    context.mock.timers.tick(expectedMs - 1);
    await Promise.resolve();
    assert.equal(settled, false);
    context.mock.timers.tick(1);
    assert.equal(await pending, true);
  };
  await wait(1500);
  await wait(2500);
  await wait(4500);
  assert.equal(await budget.beforeRetry(), false);
  assert.equal(budget.scheduled, 3);
});

test("output-state classifier covers every text, reasoning, and tool block boundary", () => {
  for (const type of [
    "text_start", "text_delta", "text_end",
    "thinking_start", "thinking_delta", "thinking_end",
    "toolcall_start", "toolcall_delta", "toolcall_end",
  ]) assert.equal(isOutputStateEvent({ type }), true, type);
  for (const type of ["start", "done", "error", "response.created"]) assert.equal(isOutputStateEvent({ type }), false, type);
});
