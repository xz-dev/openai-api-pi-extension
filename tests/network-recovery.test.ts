import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { WebSocketServer } from "ws";
import { createNetworkRecoveryBudget, isOutputStateEvent } from "../src/network-recovery.ts";
import { closeResponsesWebSockets } from "../src/responses-websocket-fetch.ts";
import { getRecoveryDiagnostics } from "../src/recovery-observability.ts";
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
  return { http, posts, gets, wsFrames, baseUrl: `http://127.0.0.1:${address.port}/v1` };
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
    const labels: Array<string | undefined> = [];
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport, sessionId: `recover-${method}-${transport}`, maxRetries: 0,
      responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 500,
      onTransport: (label) => { labels.push(label); },
    }).result();
    assert.equal(output.stopReason, "stop", output.errorMessage);
    assert.equal(output.content[0]?.type, "text");
    assert.ok(!output.diagnostics?.some((entry) => entry.type === "provider_ws_execution_unknown"));
    assert.deepEqual(host.networkRetryCalls, [{ baseMs: 1000, maxMs: 1500 }]);
    assert.ok(labels.length > 0);
    assert.ok(labels.every((label) => !label?.includes("/recovery")),
      `fresh-create retries are not same-response recovery: ${JSON.stringify(labels)}`);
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
  for (const creates of [0, 1]) test(`${method}: handshake losses after ${creates} WS creates`, { timeout: 5_000 }, async (t) => {
    resetHost();
    const server = await wireServer(t, { ws: (_body, socket) => socket.terminate() });
    let upgrades = 0;
    server.http.prependListener("upgrade", (_request, socket) => {
      if (++upgrades > creates) socket.destroy();
    });
    const stream = createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "websocket", maxRetries: 0, responseCheckpointExclude: ["*"],
    });
    const events = [];
    for await (const event of stream) events.push(event.type);
    const output = await stream.result();
    assert.deepEqual(events.filter((type) => type !== "start"), ["error"]);
    assert.deepEqual([upgrades, server.wsFrames.length, server.posts.length, server.gets.length], [4, creates, 0, 0]);
    assert.equal(host.networkRetryCalls.length, 3);
    assert.match(output.errorMessage ?? "", /after 4 transport attempts/);
    assert.equal(/earlier.*outcome unknown/i.test(output.errorMessage ?? ""), creates === 1);
    const unknown = output.diagnostics?.filter((entry) => entry.type === "provider_ws_execution_unknown") ?? [];
    assert.deepEqual(unknown.map((entry) => entry.details), creates ? [{ phase: "before_first_event", earlierAttempt: true }] : []);
  });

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
    assert.equal(output.diagnostics?.filter((entry) => entry.type === "provider_ws_execution_unknown").length, 1);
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
    const labels: Array<string | undefined> = [];
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "sse", sessionId: `background-${method}`, maxRetries: 0,
      responseCheckpointExclude: ["*"],
      onPayload: (payload: unknown) => ({ ...(payload as Record<string, unknown>), background: true, store: true }),
      onTransport: (label) => { labels.push(label); },
    }).result();
    assert.equal(output.stopReason, "stop", output.errorMessage);
    assert.equal(output.content.filter((item) => item.type === "text").map((item) => item.text).join(""), "ok");
    assert.ok(!output.diagnostics?.some((entry) => entry.type === "provider_response_replay_passthrough"));
    assert.equal(server.posts.length, 1, "reattachment is a GET on the original response id");
    assert.equal(server.gets.length, 2, "the first empty reattachment is retried once within the same budget");
    assert.equal(host.networkRetryCalls.length, 2);
    assert.deepEqual(host.networkRetryCalls.map((call) => [call.baseMs, call.maxMs]), [[1000, 1500], [2000, 2500]]);
    assert.equal(labels[0]?.includes("/recovery"), false, "the initial create is ordinary SSE, not recovery");
    assert.deepEqual(labels.slice(1), ["SSE/recovery", "SSE/recovery"]);
    const observed = getRecoveryDiagnostics(server.baseUrl, `background-${method}`);
    assert.equal(observed?.recoveryCount, 2);
    assert.ok(observed);
    assert.deepEqual(observed.recoveryEvents.map((event) => [event.label, event.kind, event.cursor, event.attempt]), [
      ["SSE/recovery", "background-get", 2, 2],
      ["SSE/recovery", "background-get", 2, 1],
    ]);
    assert.ok(observed.recoveryEvents.every((event) => event.error), "the causing transport loss is attached when available");
  });
}

test("stock: concurrent operations in the same session never share a live cursor", async (t) => {
  resetHost();
  const server = await wireServer(t, {
    post: (body, response) => {
      const id = `resp_${body.user}`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of responseEvents(id, id).slice(0, 3)) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end();
    },
    get: (url, response, request) => {
      const id = url.pathname.split("/").at(-1)!;
      assert.equal(request.headers.authorization, `Bearer ${id}`);
      assert.equal(url.searchParams.get("starting_after"), "2");
      writeSse(response, responseEvents(id, id).slice(3));
    },
  });
  const provider = createOpenAIApiProvider();
  const results = await Promise.all(methods.map((method) => provider[method](model(server.baseUrl), context, {
    apiKey: `resp_${method}`, transport: "sse", sessionId: "same-session",
    onPayload: (payload: any) => ({ ...payload, user: method, background: true, store: true }),
  }).result()));
  for (const [i, result] of results.entries()) {
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.responseId, `resp_${methods[i]}`);
  }
  assert.deepEqual([server.posts.length, server.gets.length, host.networkRetryCalls.length], [2, 2, 2]);
});

for (const method of methods) for (const tool of [false, true]) for (const inBand of [false, true]) {
  test(`${method}: stock GET ${inBand ? "SSE overloaded" : "503"} after ${tool ? "tool" : "text"} output vetoes outer replay`, async (t) => {
    resetHost();
    const all = responseEvents("resp_unavailable", "partial");
    const server = await wireServer(t, {
      post: (_, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const events = tool ? [all[0], { type: "response.output_item.added", sequence_number: 1, output_index: 0,
          item: { type: "function_call", call_id: "call_1", id: "fc_1", name: "echo", arguments: "" } }] : all.slice(0, 3);
        for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.end();
      },
      get: (_, response) => {
        if (inBand) writeSse(response, [{ type: "error", code: "server_error", message: "overloaded", sequence_number: tool ? 2 : 3 }]);
        else response.writeHead(503).end();
      },
    });
    let calls = 0;
    const output = await retryAssistantCall(async () => {
      calls++;
      return createOpenAIApiProvider()[method](model(server.baseUrl), context, {
        apiKey: "recovery-key", transport: "sse", onPayload: (payload: any) => ({ ...payload, background: true, store: true }),
      }).result();
    }, { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 2 });
    assert.deepEqual([calls, server.posts.length, server.gets.length], [1, 1, 1]);
    assert.equal(output.stopReason, "error");
    assert.equal(output.content[0]?.type, tool ? "toolCall" : "text");
    assert.ok(output.diagnostics?.some((d) => d.type === "provider_response_no_regeneration" && (inBand || d.details?.status === 503)));
  });
}

for (const fault of ["duplicate-id", "deadline"] as const) test(`stock replay: ${fault} cannot start a GET`, async (t) => {
  resetHost();
  const all = responseEvents("resp_untrusted", "partial");
  const server = await wireServer(t, {
    post: (_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [sequence_number, event] of all.slice(1, 3).entries()) {
        response.write(`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
      }
      if (fault === "duplicate-id") response.end(`data: ${JSON.stringify(all[0])}\n\n`);
    },
    get: (_, response) => { response.writeHead(403).end(); },
  });
  const signal = AbortSignal.timeout(2500);
  const output = await createOpenAIApiProvider().stream(model(server.baseUrl), context, {
    apiKey: "recovery-key", transport: "sse", timeoutMs: 350, signal,
    onPayload: (payload: any) => ({ ...payload, background: true, store: true }),
  }).result();
  assert.equal(signal.aborted, false, "the request deadline must stop the stalled body before the caller guard");
  assert.equal(output.stopReason, "error");
  assert.deepEqual([server.posts.length, server.gets.length, host.networkRetryCalls.length], [1, 0, 0]);
});

for (const method of methods) test(`${method}: stock cursor preserves a fragmented tool call in one parser`, async (t) => {
  resetHost();
  const tool = { id: "fc_1", type: "function_call", call_id: "call_1", name: "echo", arguments: "" };
  const done = { ...tool, status: "completed", arguments: '{"n":42}' };
  const events = [
    { type: "response.created", response: { id: "resp_tool", status: "in_progress" } },
    { type: "response.output_item.added", item: tool, output_index: 0 },
    { type: "response.function_call_arguments.delta", item_id: tool.id, output_index: 0, delta: '{"n":' },
    { type: "response.function_call_arguments.delta", item_id: tool.id, output_index: 0, delta: '42}' },
    { type: "response.output_item.done", item: done, output_index: 0 },
    { type: "response.completed", response: { id: "resp_tool", status: "completed", output: [done] } },
  ].map((event, sequence_number) => ({ ...event, sequence_number }));
  const server = await wireServer(t, {
    post: (_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events.slice(0, 3)) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end(`data: ${JSON.stringify(events[3]).slice(0, 32)}`);
    },
    get: (url, response) => {
      assert.equal(url.searchParams.get("starting_after"), "2");
      writeSse(response, events.slice(2));
    },
  });
  const stream = createOpenAIApiProvider()[method](model(server.baseUrl), context, {
    apiKey: "recovery-key", transport: "sse", onPayload: (payload: any) => ({ ...payload, background: true, store: true }),
  });
  const types: string[] = [];
  for await (const event of stream) types.push(event.type);
  const output = await stream.result();
  assert.equal(output.stopReason, "toolUse", output.errorMessage);
  assert.equal(output.content.length, 1);
  assert.deepEqual(output.content[0].type === "toolCall" && output.content[0].arguments, { n: 42 });
  assert.equal(types.filter((type) => type === "toolcall_end").length, 1);
  assert.equal(server.posts.length, 1);
  assert.equal(server.gets.length, 1);
});

for (const method of methods) for (const fault of ["gap", "wrong-id", "denied", "exhaust", "cancel", "store-false", "duplicate"] as const) {
  test(`${method}: stock background replay ${fault}`, async (t) => {
    const controller = new AbortController();
    resetHost(() => {
      if (fault === "cancel") queueMicrotask(() => controller.abort());
      return 0;
    });
    const all = responseEvents("resp_original", "ok");
    const server = await wireServer(t, {
      post: (_, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of all.slice(0, 3)) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.end(': idle\n\ndata: {"type":"keepalive"}\n\ndata: {"type":"partial');
      },
      get: (url, response, request) => {
        assert.equal(request.headers.authorization, "Bearer recovery-key");
        assert.equal(url.pathname, "/v1/responses/resp_original");
        assert.equal(url.searchParams.get("starting_after"), "2");
        assert.equal(request.headers["content-encoding"], undefined);
        if (fault === "denied") return void response.writeHead(403).end();
        if (fault === "exhaust") return void response.writeHead(200, { "content-type": "text/event-stream" }).end();
        if (fault === "gap") return writeSse(response, all.slice(4));
        if (fault === "wrong-id") return writeSse(response, responseEvents("resp_other", "bad"));
        writeSse(response, all.slice(2));
      },
    });
    const output = await createOpenAIApiProvider()[method](model(server.baseUrl), context, {
      apiKey: "recovery-key", transport: "sse", signal: controller.signal,
      onPayload: (payload: any) => ({ ...payload, background: true, store: fault !== "store-false" }),
    }).result();
    assert.equal(server.posts.length, 1);
    assert.equal(server.gets.length, fault === "exhaust" ? 3 : fault === "cancel" || fault === "store-false" ? 0 : 1);
    assert.equal(host.networkRetryCalls.length, fault === "cancel" ? 1 : server.gets.length);
    assert.equal(output.stopReason, fault === "duplicate" ? "stop" : fault === "cancel" ? "aborted" : "error");
    if (fault === "denied") {
      assert.match(output.errorMessage ?? "", /403/);
      assert.equal(getRecoveryDiagnostics(server.baseUrl)?.recoveryEvents[0]?.rejectedStatus, 403);
    }
    assert.equal(output.content[0]?.type === "text" && output.content[0].text, "ok");
  });
}

for (const mode of ["exhaust", "cancel", "deadline"] as const) {
  test(`foreground GET shares one bounded recovery clock: ${mode}`, { timeout: 4000 }, async (t) => {
    const baseUrl = "https://fixture.invalid/v1";
    const previous = process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
    process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = baseUrl;
    t.after(() => {
      if (previous === undefined) delete process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
      else process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = previous;
      closeResponsesWebSockets();
    });
    t.mock.timers.enable({ apis: ["setTimeout"], now: 0 });
    const waits = [1000, 2250, 4500];
    const scheduled = waits.map(() => Promise.withResolvers<void>());
    const ctl = new AbortController();
    let sample = 0, creates = 0, gets = 0, cancels = 0;
    resetHost(() => {
      scheduled[sample]!.resolve();
      return waits[sample++]!;
    });
    const stream = createOpenAIApiProvider().streamSimple(model(baseUrl), context, {
      transport: "sse", apiKey: "fixture", signal: ctl.signal, maxRetries: 0,
      onPayload: (payload: any) => ({ ...payload, store: true }),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "GET") {
          gets++;
          assert.ok(request.headers.has("x-responses-operation"));
          throw new TypeError("fetch failed");
        }
        if (request.url.endsWith("/cancel")) {
          cancels++;
          return new Response(null);
        }
        creates++;
        const prefix = responseEvents("resp_fixture", "partial").slice(0, 3);
        return new Response(prefix.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: {
          "content-type": "text/event-stream", "x-responses-retention": "v1; grace=300", "x-responses-operation": "A".repeat(43),
        } });
      },
    });
    for (const [index, ms] of waits.entries()) {
      await scheduled[index]!.promise;
      t.mock.timers.tick(ms - 1);
      await Promise.resolve();
      assert.equal(gets, index);
      if (mode !== "exhaust") {
        ctl.abort(new DOMException(mode, mode === "deadline" ? "TimeoutError" : "AbortError"));
        break;
      }
      t.mock.timers.tick(1);
    }
    const output = await stream.result();
    assert.equal(output.stopReason, mode === "exhaust" ? "error" : "aborted");
    assert.deepEqual([creates, gets, cancels], mode === "exhaust" ? [1, 3, 0] : [1, 0, 1]);
    assert.deepEqual(host.networkRetryCalls, [1000, 2000, 4000].slice(0, mode === "exhaust" ? 3 : 1).map(baseMs => ({ baseMs, maxMs: baseMs + 500 })));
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
