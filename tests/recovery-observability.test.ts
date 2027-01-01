import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { createOpenAIApiProvider } from "../index.ts";
import {
  closeResponsesWebSockets,
  createResponsesWebSocketBridge,
  recordActualResponsesTransport,
} from "../src/responses-websocket-fetch.ts";
import {
  formatRecoveryDiagnostics,
  getRecoveryDiagnostics,
  observeRecoveryEvent,
  observeRecoveryRejection,
  observeResponsesRetentionHandshake,
  resetRecoveryDiagnostics,
  sanitizeRecoveryDiagnostic,
} from "../src/recovery-observability.ts";
import { readJsonBody } from "./fixtures/wire-decode.ts";

function responseEvents(id: string, text = "ok") {
  const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }] };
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
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
}

function model(baseUrl: string) {
  return {
    id: "mock-observability", name: "Mock", provider: "openai-api-extension", api: "openai-responses" as const,
    baseUrl, reasoning: false, input: ["text"] as ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
  };
}

const context = { messages: [{ role: "user" as const, content: "one", timestamp: 1 }] };
const validProof = "A".repeat(43);

test("retention handshake states distinguish unknown, absent, malformed, unconfirmed and observed without retaining proof", () => {
  const baseUrl = "http://gateway.invalid/v1";
  resetRecoveryDiagnostics();
  assert.match(formatRecoveryDiagnostics(baseUrl, "state")[0]!, /unknown/);

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, null, null);
  assert.equal(getRecoveryDiagnostics(baseUrl, "state")?.retention.http?.state, "absent");

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, "v1; grace=300", null);
  let current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "unconfirmed");
  assert.equal(current?.operation, "absent");

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, "v1; grace=300", "short");
  current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "unconfirmed");
  assert.equal(current?.operation, "malformed");
  assert.equal(current?.operationDetail, "length=5 base64url");
  assert.ok(!JSON.stringify(current).includes("short"));

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, "v1; grace=301", validProof);
  current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "malformed");
  assert.equal(Object.hasOwn(current ?? {}, "retentionValue"), false);
  assert.ok(!formatRecoveryDiagnostics(baseUrl, "state").join("\n").includes("grace=301"), "malformed header text is not retained or displayed");

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, "v1; grace=300", [validProof, validProof]);
  current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "unconfirmed");
  assert.equal(current?.operation, "duplicate");

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, ["v1; grace=300", "v1; grace=300"], validProof);
  current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "unconfirmed");
  assert.equal(current?.retention, "duplicate");

  observeResponsesRetentionHandshake(baseUrl, "state", "http", 200, "v1; grace=300", validProof);
  current = getRecoveryDiagnostics(baseUrl, "state")?.retention.http;
  assert.equal(current?.state, "observed");
  const rendered = formatRecoveryDiagnostics(baseUrl, "state").join("\n");
  assert.match(rendered, /not negotiated by this plugin/);
  assert.match(rendered, /not proof of replay health/);
  assert.ok(!rendered.includes(validProof));
  assert.ok(!JSON.stringify(getRecoveryDiagnostics(baseUrl, "state")).includes(validProof));
  assert.equal(sanitizeRecoveryDiagnostic(new Error("socket lost Bearer secret resp_secret")), "Error");
  assert.equal(sanitizeRecoveryDiagnostic(Object.assign(new Error("reset"), { code: "ECONNRESET" })), "Error code=ECONNRESET");
  assert.equal(sanitizeRecoveryDiagnostic({ name: "AttackerControlled", message: validProof }), "unknown transport error");

  observeRecoveryEvent(baseUrl, "other-session", { label: "SSE/recovery", transport: "sse", kind: "background-get", cursor: 1, attempt: 1 });
  resetRecoveryDiagnostics("state");
  assert.equal(getRecoveryDiagnostics(baseUrl, "state"), undefined);
  assert.equal(getRecoveryDiagnostics(baseUrl, "other-session")?.recoveryCount, 1);
  resetRecoveryDiagnostics();
  for (let index = 0; index < 70; index++) {
    observeResponsesRetentionHandshake(baseUrl, `bounded-${index}`, "http", 200, null, null);
  }
  assert.equal(getRecoveryDiagnostics(baseUrl, "bounded-0"), undefined, "oldest gateway state is evicted");
  assert.equal(getRecoveryDiagnostics(baseUrl, "bounded-69")?.retention.http?.state, "absent");
  resetRecoveryDiagnostics();
});

test("HTTP initial create observes handshake fields without sending an offer and ordinary SSE is not recovery", async (t) => {
  resetRecoveryDiagnostics();
  const requestHeaders: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/responses");
    requestHeaders.push({ ...request.headers });
    await readJsonBody(request);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "x-responses-retention": "v1; grace=300",
      "x-responses-operation": validProof,
    });
    writeSse(response, responseEvents("resp_http_observed"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    closeResponsesWebSockets();
    await new Promise<void>((resolve) => (server as Server).close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const labels: Array<string | undefined> = [];
  const output = await createOpenAIApiProvider().streamSimple(model(baseUrl), context, {
    apiKey: "observability-key", transport: "sse", sessionId: "observe-http", maxRetries: 0,
    responseCheckpointExclude: ["*"], onTransport: (label) => { labels.push(label); },
  }).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(requestHeaders.length, 1);
  assert.equal(requestHeaders[0]!["x-responses-retention"], undefined, "observability must not send the future offer");
  assert.equal(requestHeaders[0]!["x-responses-operation"], undefined);
  const current = getRecoveryDiagnostics(baseUrl, "observe-http")?.retention.http;
  assert.equal(current?.state, "observed");
  assert.equal(current?.graceSeconds, 300);
  assert.ok(labels.length > 0);
  assert.ok(labels.every((label) => !label?.includes("/recovery")), JSON.stringify(labels));
  const rendered = formatRecoveryDiagnostics(baseUrl, "observe-http").join("\n");
  assert.match(rendered, /observed v1 grace=300s/);
  assert.ok(!rendered.includes(validProof));
});

test("WS 101 observes handshake fields without sending an offer and ordinary WS full is not recovery", async (t) => {
  resetRecoveryDiagnostics();
  const upgradeRequests: Array<Record<string, unknown>> = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on("headers", (headers, request) => {
    upgradeRequests.push({ ...request.headers });
    headers.push("X-Responses-Retention: v1; grace=300");
    headers.push(`X-Responses-Operation: ${validProof}`);
  });
  wss.on("connection", (socket) => {
    socket.on("message", () => {
      for (const event of responseEvents("resp_ws_observed")) socket.send(JSON.stringify(event));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    closeResponsesWebSockets();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const labels: Array<string | undefined> = [];
  const output = await createOpenAIApiProvider().streamSimple(model(baseUrl), context, {
    apiKey: "observability-key", transport: "websocket", sessionId: "observe-ws", maxRetries: 0,
    responseCheckpointExclude: ["*"], websocketConnectTimeoutMs: 1000,
    onTransport: (label) => { labels.push(label); },
  }).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(upgradeRequests.length, 1);
  assert.equal(upgradeRequests[0]!["x-responses-retention"], undefined, "observability must not send the future offer");
  assert.equal(upgradeRequests[0]!["x-responses-operation"], undefined);
  const current = getRecoveryDiagnostics(baseUrl, "observe-ws")?.retention.websocket;
  assert.equal(current?.state, "observed");
  assert.equal(current?.status, 101);
  assert.deepEqual(labels, ["WS/full"]);
  const rendered = formatRecoveryDiagnostics(baseUrl, "observe-ws").join("\n");
  assert.match(rendered, /Retention handshake WS 101: observed v1 grace=300s/);
  assert.ok(!rendered.includes(validProof));
});

test("WS-origin background GET is labelled and recorded as SSE/recovery, never WS attach", async () => {
  resetRecoveryDiagnostics();
  const baseUrl = "http://gateway.invalid/v1";
  const sessionId = "ws-origin-get";
  recordActualResponsesTransport(baseUrl, "websocket-cached", sessionId);
  const labels: Array<string | undefined> = [];
  const bridge = createResponsesWebSocketBridge(model(baseUrl), {
    apiKey: "observability-key", transport: "websocket", sessionId,
    onTransport: (label) => { labels.push(label); },
    fetch: async () => new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const response = await bridge.fetch(`${baseUrl}/responses/resp_secret?stream=true&starting_after=42`, { method: "GET" });
  assert.equal(response.status, 200);
  assert.deepEqual(labels, ["SSE/recovery"]);
  const events = getRecoveryDiagnostics(baseUrl, sessionId)?.recoveryEvents ?? [];
  assert.equal(events.length, 1);
  assert.equal(events[0]?.label, "SSE/recovery");
  assert.equal(events[0]?.transport, "sse");
  assert.equal(events[0]?.kind, "background-get");
  assert.equal(events[0]?.cursor, 42);
  assert.equal(events[0]?.attempt, 1);
  assert.equal(events[0]?.originTransport, "websocket");
  assert.equal(events[0]?.fallback, "websocket→sse");
  assert.ok(!JSON.stringify(events).includes("resp_secret"));
  closeResponsesWebSockets(sessionId);
});

test("overlapping attempt numbers cannot misattribute another request's failure", () => {
  const url = "https://fixture.invalid/v1";
  const first = observeRecoveryEvent(url, "shared", { kind: "foreground-get", label: "SSE/recovery", transport: "sse", attempt: 1, cursor: 42 });
  observeRecoveryEvent(url, "shared", { kind: "foreground-get", label: "SSE/recovery", transport: "sse", attempt: 1, cursor: 7 });
  observeRecoveryRejection(first, 403);
  const events = getRecoveryDiagnostics(url, "shared")!.recoveryEvents;
  assert.deepEqual(events.map(e => [e.cursor, e.outcome, e.rejectedStatus]), [[7, undefined, undefined], [42, "rejected", 403]]);
  resetRecoveryDiagnostics("shared");
});

test("/provider-info renders detailed redacted recovery diagnostics", async (t) => {
  resetRecoveryDiagnostics();
  const agentDir = await mkdtemp(join(tmpdir(), "openai-api-recovery-info-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await writeFile(join(agentDir, "openai-api-extension.yaml"), 'chain: ["@self"]\n');
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(agentDir, { recursive: true, force: true });
  });
  let probes = 0;
  const server = createServer((request, response) => {
    probes++;
    assert.equal(request.headers.authorization, "Bearer provider-info-key");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ models: [{ slug: "info-model", context_window: 64000, max_tokens: 1024 }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    closeResponsesWebSockets();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  observeResponsesRetentionHandshake(baseUrl, "test", "http", 200, "v1; grace=300", validProof);
  observeResponsesRetentionHandshake(baseUrl, "test", "websocket", 101, "v1; grace=300", validProof, true);
  // Synthetic rendering fixture only: the bridge currently replays via SSE GET, not WS resume.
  observeRecoveryEvent(baseUrl, "test", {
    label: "WS/recovery", transport: "websocket", kind: "websocket-resume", attempt: 1, cursor: 5, outcome: "interrupted",
  });
  observeRecoveryEvent(baseUrl, "test", {
    label: "SSE/recovery", transport: "sse", kind: "background-get", cursor: 7, attempt: 2, rejectedStatus: 503,
    originTransport: "websocket", fallback: "websocket→sse",
    error: new Error(`socket lost Bearer provider-info-key resp_secret`),
  });

  const extension = (await import("../index.ts")).default;
  const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
  const pi = {
    on: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: never) => Promise<void> }) => { commands.set(name, command); },
    registerProvider: () => undefined,
    registerEntryRenderer: () => undefined,
    appendEntry: () => undefined,
  };
  await extension(pi as never);
  const notices: { message: string; type?: string }[] = [];
  await commands.get("provider-info")!.handler("", {
    hasUI: true,
    ui: { notify: (message: string, type?: string) => notices.push({ message, type }) },
    sessionManager: { getSessionId: () => "test" },
    cwd: process.cwd(),
    isProjectTrusted: () => true,
    modelRegistry: { getProviderAuth: async () => ({ auth: { baseUrl, apiKey: "provider-info-key" } }) },
  } as never);
  assert.equal(probes, 0, "status rendering must not trigger another request");
  const message = notices.at(-1)?.message ?? "";
  assert.match(message, /Retention handshake HTTP: observed v1 grace=300s/);
  assert.match(message, /not negotiated by this plugin/);
  assert.match(message, /Retention handshake WS 101: negotiated v1 grace=300s \(WS 101, /);
  assert.match(message, /Actual same-response recovery: 2 events observed/);
  assert.match(message, /Recovery event: WS\/recovery websocket-resume attempt=1 cursor=5 outcome=interrupted/);
  assert.match(message, /Recovery event: SSE\/recovery background-get attempt=2 cursor=7 origin=websocket fallback=websocket→sse/);
  assert.match(message, /rejectedStatus=503/);
  assert.match(message, /cross-call recovery unavailable/);
  assert.ok(!message.includes(validProof), "opaque proof must never be printed");
  assert.ok(!message.includes("resp_secret"), "response IDs must never be printed");
  assert.ok(!message.includes("provider-info-key"), "API key must never be printed");
});
