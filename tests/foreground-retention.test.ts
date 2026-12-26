// Optional integration: KEEPER_TEST_BINARY and RELAY_TEST_BINARY point at local Go builds.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as tcpServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { ResponsesWS } from "openai/resources/responses/ws";
import { decodeJsonBody } from "./fixtures/wire-decode.ts";
import { createOpenAIApiProvider } from "../index.ts";
import { formatRecoveryDiagnostics } from "../src/recovery-observability.ts";
import { closeResponsesWebSockets, createResponsesWebSocketBridge } from "../src/responses-websocket-fetch.ts";

const keeper = process.env.KEEPER_TEST_BINARY;
const relay = process.env.RELAY_TEST_BINARY;
const host = "127.0.0.1";
async function listen(server: Server) {
  server.listen(0, host);
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return addr.port;
}

async function start(t: TestContext, binary: string, upstream: number, extra: Record<string, string>, logs: string[]) {
  const probe = tcpServer();
  const port = await listen(probe);
  await new Promise<void>((done) => probe.close(() => done()));
  const child = spawn(binary, [], { env: { LISTEN_ADDR: `${host}:${port}`, UPSTREAM_URL: `http://${host}:${upstream}`, ...extra } });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
    if (logs.length < 80) logs.push(String(chunk).slice(0, 2048));
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://${host}:${port}/healthz`).then(r => r.ok, () => false)) return port;
    assert.equal(child.exitCode, null, "fixture exited before readiness");
    await delay(15);
  }
  throw new Error("fixture not ready");
}

for (const mode of ["untrusted", "store-false", "no-proof", "duplicate-proof", "cancel", "duplicate", "conflict", "gap", "wrong-id", "redirect"] as const) {
  test(`foreground negotiation and replay: ${mode}`, async (t) => {
    const baseUrl = "https://gateway.invalid/v1";
    const old = process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
    process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = mode === "untrusted" ? `${baseUrl}-other` : baseUrl;
    t.after(() => {
      if (old === undefined) delete process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
      else process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = old;
      closeResponsesWebSockets();
    });
    const ctl = new AbortController();
    const proof = "A".repeat(43);
    const event = { type: "response.created", sequence_number: 0, response: { id: "resp_fixture", background: false } };
    const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    const deltas = Array.from({ length: 42 }, (_, i) => ({ type: "response.output_text.delta", sequence_number: i + 1, delta: "a" }));
    const last = deltas[41]!;
    const calls: string[] = [];
    const sent: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      calls.push(req.method);
      assert.ok(!req.url.includes(proof) && url.origin === new URL(baseUrl).origin);
      if (calls.length === 1) {
        assert.ok(!req.headers.has("x-responses-operation"));
        assert.equal(req.headers.has("x-responses-retention"), mode !== "untrusted" && mode !== "store-false");
        const headers = new Headers({ "content-type": "text/event-stream", "x-responses-retention": "v1; grace=300" });
        if (mode !== "no-proof") headers.append("x-responses-operation", proof);
        if (mode === "duplicate-proof") headers.append("x-responses-operation", proof);
        return new Response(frame(event) + deltas.map(frame).join(""), { headers });
      }
      assert.ok(req.headers.get("x-responses-operation") === proof && !req.headers.has("x-responses-retention"));
      assert.equal(req.redirect, "error");
      if (mode === "cancel") {
        assert.equal(url.pathname, "/v1/responses/resp_fixture/cancel");
        return new Response(null);
      }
      assert.equal(url.search, "?stream=true&starting_after=42");
      if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://wrong.invalid/" } });
      const tail = { type: "response.completed", sequence_number: mode === "gap" ? 44 : 43,
        response: { id: mode === "wrong-id" ? "resp_other" : event.response.id, status: "completed" } };
      return new Response(frame({ type: "keepalive" }) + frame(mode === "conflict" ? { ...last, delta: "b" } : last) + frame(tail),
        { headers: { "content-type": "text/event-stream" } });
    };
    const bridge = createResponsesWebSocketBridge({ id: "fixture", provider: "openai-api-extension", api: "openai-responses", baseUrl } as never, {
      apiKey: "fixture-key", transport: "sse", signal: ctl.signal, fetch: sent,
      foregroundReplay: { enabled: false, requested: false, reason: "host_unsupported", configuredTransport: "sse" },
      beforeNetworkRetry: async () => {
        if (mode === "cancel") ctl.abort();
        return true;
      },
    });
    const response = await bridge.fetch(`${baseUrl}/responses`, { method: "POST", body: JSON.stringify({ stream: true, store: mode !== "store-false" }) });
    if (["untrusted", "store-false", "no-proof", "duplicate-proof"].includes(mode)) {
      await response.text();
      assert.deepEqual(calls, ["POST"]);
    } else {
      assert.ok(!response.headers.has("x-responses-operation"));
      if (mode === "duplicate") {
        const output = await response.text();
        assert.equal(output.match(/response.created/g)?.length, 1);
        assert.equal(output.match(/response.output_text.delta/g)?.length, 42);
        assert.equal(output.match(/response.completed/g)?.length, 1);
      } else {
        await assert.rejects(response.text(), /abort|Conflicting|gap|changed|rejected/i);
      }
      assert.deepEqual(calls, ["POST", mode === "cancel" ? "POST" : "GET"]);
    }
    const diagnostics = formatRecoveryDiagnostics(baseUrl).join("\n");
    assert.ok(!diagnostics.includes(proof));
    if (mode === "no-proof" || mode === "duplicate-proof") assert.match(diagnostics, /offered, not confirmed/);
    if (mode === "untrusted") assert.match(diagnostics, /not offered \(untrusted endpoint\)/);
  });
}

for (const mode of ["drain", "cancel", "keeper-off"] as const) {
  test(`foreground rollback: ${mode}`, { skip: !keeper || !relay, timeout: 10000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "retention-rollback-"));
    const previous = process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
    const logs: string[] = [];
    const finish = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<number>();
    let creates = 0, checks = 0, gets = 0;
    const upstream = createServer(async (req, res) => {
      assert.ok(!req.headers["x-responses-retention"] && !req.headers["x-responses-operation"]);
      if (req.url?.startsWith("/v1/sub2api/billing")) { checks++; res.end("{}"); return; }
      assert.equal(req.method, "POST");
      const n = ++creates;
      req.resume();
      const id = `resp_control_${n}`;
      const item = { id: "msg_a", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
      const emit = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      emit({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      emit({ type: "response.output_item.added", item: { ...item, content: [] }, output_index: 0 });
      emit({ type: "response.output_text.delta", item_id: "msg_a", output_index: 0, content_index: 0, delta: "ok" });
      if (n === 1) {
        res.on("close", () => stopped.resolve());
        await finish.promise;
      }
      if (res.destroyed) return;
      emit({ type: "response.output_item.done", item, output_index: 0 });
      emit({ type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
    });
    t.after(() => {
      finish.resolve();
      upstream.closeAllConnections(); upstream.close();
      if (previous === undefined) delete process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
      else process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = previous;
    });
    const up = await listen(upstream);
    const keep = await start(t, keeper!, up, { STORE_DIR: dir, FOREGROUND_RETENTION: String(mode !== "keeper-off") }, logs);
    const edge = await start(t, relay!, keep, { WS_PING_INTERVAL: "15s" }, logs);
    t.after(() => rm(dir, { recursive: true, force: true }));
    const baseUrl = `http://${host}:${edge}/v1`;
    process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = baseUrl;
    const negotiations: boolean[][] = [];
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET") gets++;
      const response = await fetch(req);
      if (req.url.endsWith("/cancel")) {
        assert.ok(req.headers.has("x-responses-operation"));
        cancelled.resolve(response.status);
      } else {
        negotiations.push([req.headers.has("x-responses-retention"), response.headers.has("x-responses-operation")]);
      }
      return response;
    };
    const provider = createOpenAIApiProvider();
    const oldClient = process.env.RETENTION_TEST_OLD_CLIENT;
    const prior = oldClient ? (await import(pathToFileURL(oldClient).href)).createOpenAIApiProvider() : undefined;
    const startTurn = (signal: AbortSignal, client = provider) => client.streamSimple({
      id: "fixture", name: "Fixture", provider: "openai-api-extension", api: "openai-responses", baseUrl,
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 1024,
    }, { messages: [{ role: "user", content: "fixture", timestamp: 1 }] }, {
      apiKey: "fixture-key", transport: "sse", fetch: send, maxRetries: 0, signal,
      onPayload: (payload: any) => ({ ...payload, store: true }),
    });
    const ctl = new AbortController();
    const first = startTurn(AbortSignal.any([ctl.signal, AbortSignal.timeout(7000)]));
    let switched = false;
    for await (const event of first) {
      if (event.type !== "text_delta" || switched) continue;
      switched = true;
      if (prior) {
        const legacy = await startTurn(AbortSignal.timeout(3000), prior).result();
        assert.equal(legacy.stopReason, "stop");
      }
      delete process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
      const ordinary = await startTurn(AbortSignal.timeout(3000)).result();
      assert.equal(ordinary.stopReason, "stop");
      if (mode === "cancel") ctl.abort();
      else finish.resolve();
    }
    assert.ok(switched);
    assert.equal((await first.result()).stopReason, mode === "cancel" ? "aborted" : "stop");
    if (mode === "cancel") {
      assert.equal(await cancelled.promise, 200);
      await stopped.promise;
    }
    const count = prior ? 3 : 2;
    assert.equal(negotiations.length, count);
    assert.deepEqual(negotiations[0], [true, mode !== "keeper-off"]);
    for (const next of negotiations.slice(1)) assert.deepEqual(next, [false, false]);
    assert.deepEqual([creates, checks, gets], [count, mode === "cancel" ? 1 : 0, 0]);
  });
}

const live = (["stream", "streamSimple"] as const).flatMap(method =>
  (["sse", "auto", "websocket"] as const).map(transport => ({ method, transport, phase: "live" as const })));
const offline = (["sse", "auto"] as const).flatMap(transport =>
  (["offline-completed", "offline-failed"] as const).map(phase => ({ method: "streamSimple" as const, transport, phase })));
const defaults = (["stream", "streamSimple"] as const).flatMap(method =>
  (["sse", "auto"] as const).map(transport => ({ method, transport, phase: "default" as const })));
for (const { method, transport, phase } of [...live, ...offline, ...defaults]) {
  test(`${method}/${transport} ${phase}: cut event 43 between Pi and the real relay + Keeper`, { skip: !keeper || !relay, timeout: 15000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "retention-integration-"));
    const logs: string[] = [];
    let creates = 0, upgrades = 0, checks = 0, cuts = 0, gets = 0;
    const offlineEnd = phase === "offline-completed" || phase === "offline-failed";
    const stores: unknown[] = [];
    const original = ResponsesWS.prototype.send;
    t.mock.method(ResponsesWS.prototype, "send", function (this: ResponsesWS, event: Parameters<typeof original>[0]) {
      if (event.type === "response.create") stores.push(event.store);
      return original.call(this, event);
    });
    const prefix = Promise.withResolvers<void>();
    const attached = Promise.withResolvers<void>();
    const short = "a".repeat(41);
    const suffix = "suffix".repeat(128);
    const produce = async (send: (event: unknown) => void) => {
      creates++;
      const id = "resp_fixture";
      const item = { id: "msg_a", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: short + suffix, annotations: [] }] };
      send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
      send({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
      const delta = (value: string) => send({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: value });
      for (const char of short) delta(char);
      await prefix.promise;
      delta(suffix);
      if (!offlineEnd) await attached.promise;
      if (phase === "offline-failed") {
        send({ type: "response.failed", response: { id, status: "failed", output: [], error: { code: "fixture_failure", message: "fixture failed" } } });
        return;
      }
      send({ type: "response.output_item.done", output_index: 0, item });
      send({ type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } });
    };
    const checkHeaders = (headers: Record<string, unknown>) => {
      assert.ok(!headers["x-responses-operation"] && !headers["x-responses-retention"], "private negotiation reached provider");
    };
    const upstream = createServer(async (req, res) => {
      checkHeaders(req.headers);
      if (req.url?.startsWith("/v1/sub2api/billing")) {
        checks++;
        res.end("{}");
        return;
      }
      assert.equal(req.method, "POST");
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      await produce(event => res.write(`data: ${JSON.stringify(event)}\n\n`));
      res.end();
    });
    const ws = new WebSocketServer({ server: upstream });
    ws.on("connection", (socket, req) => {
      checkHeaders(req.headers);
      upgrades++;
      socket.on("message", raw => {
        assert.equal(JSON.parse(String(raw)).type, "response.create");
        void produce(event => socket.send(JSON.stringify(event)));
      });
    });
    const up = await listen(upstream);
    t.after(() => {
      prefix.resolve(); attached.resolve();
      for (const socket of ws.clients) socket.terminate();
      ws.close(); upstream.closeAllConnections(); upstream.close();
    });
    const keep = await start(t, keeper!, up, { STORE_DIR: dir, FOREGROUND_RETENTION: "true" }, logs);
    const edge = await start(t, relay!, keep, { WS_PING_INTERVAL: "15s" }, logs);
    let cut = false, receivedTail = false, offered = false, confirmed = false;
    const sockets = new Set<Socket>();
    const fault = tcpServer(client => {
      const remote = connect(edge, host);
      for (const socket of [client, remote]) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => sockets.delete(socket));
      }
      let firstWrite = true;
      client.on("data", chunk => {
        if (!firstWrite) return;
        firstWrite = false;
        offered ||= /\r\nx-responses-retention: v1\r\n/i.test(chunk.toString("latin1"));
      });
      client.pipe(remote);
      client.on("close", () => remote.destroy());
      let held = Buffer.alloc(0);
      const drop = () => {
        cut = false;
        cuts++;
        client.end(held.subarray(0, 12));
        remote.destroy();
      };
      remote.on("end", () => {
        if (held.length && cut) { receivedTail = true; drop(); }
        else client.end();
      });
      let firstRead = true;
      remote.on("data", data => {
        if (firstRead) {
          firstRead = false;
          confirmed ||= /\r\nx-responses-retention: v1; grace=300\r\n/i.test(data.toString("latin1"));
        }
        if (!cut) { client.write(data); return; }
        held = Buffer.concat([held, data]);
        assert.ok(held.length < 65536);
        if (!offlineEnd) drop();
        else if (transport === "sse" && held.includes("\r\n0\r\n\r\n")) {
          receivedTail = true;
          drop();
        }
      });
    });
    const baseUrl = `http://${host}:${await listen(fault)}/v1`;
    const old = process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
    process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = baseUrl;
    t.after(async () => {
      if (old === undefined) delete process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL;
      else process.env.OPENAI_API_EXTENSION_RETENTION_BASE_URL = old;
      closeResponsesWebSockets();
      for (const socket of sockets) socket.destroy();
      fault.close();
      await rm(dir, { recursive: true, force: true });
    });
    let proof = "";
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && phase === "default") {
        const body = decodeJsonBody(Buffer.from(await request.clone().arrayBuffer()), request.headers.get("content-encoding"));
        stores.push((body as { store?: boolean }).store);
      }
      if (request.method === "GET") {
        if (offlineEnd) assert.ok(receivedTail, "GET started before the relay ended the original response");
        gets++;
        const url = new URL(request.url);
        assert.equal(url.origin, new URL(baseUrl).origin);
        assert.equal(url.search, "?stream=true&starting_after=42");
        assert.equal(request.redirect, "error");
        proof = request.headers.get("x-responses-operation") ?? "";
        assert.ok(proof.length === 43 && !request.url.includes(proof));
      }
      const res = await fetch(request);
      if (request.method === "GET") attached.resolve();
      return res;
    };
    const model = { id: "fixture", name: "Fixture", provider: "openai-api-extension", api: "openai-responses" as const,
      baseUrl, reasoning: false, input: ["text"] as ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 1024 };
    const labels: string[] = [];
    const source = createOpenAIApiProvider()[method](model, { messages: [{ role: "user", content: "test", timestamp: 1 }] }, {
      apiKey: "fixture-key", transport, fetch: send, sessionId: "fixture", maxRetries: 0, signal: AbortSignal.timeout(11000),
      ...(phase === "default" ? {} : { onPayload: (payload: any) => ({ ...payload, store: true }) }),
      onTransport: label => { if (label) labels.push(label); },
    });
    let visible = "", terminals = 0;
    for await (const event of source) {
      if (event.type === "text_delta") {
        visible += event.delta;
        if (visible === short) { cut = true; prefix.resolve(); }
      }
      if (event.type === "done") terminals++;
    }
    const output = await source.result();
    assert.deepEqual([creates, upgrades, cuts], [1, transport === "sse" ? 0 : 1, 1]);
    if (phase === "default") {
      assert.deepEqual(stores, [transport === "auto"], "unexpected SDK storage selection");
      assert.deepEqual([offered, confirmed], [transport === "auto", transport === "auto"]);
      const lines = formatRecoveryDiagnostics(baseUrl, "fixture").join("\n");
      assert.ok(lines.includes(transport === "auto" ? "offered and confirmed" : "not offered (store:false)"));
    }
    if (transport === "websocket" || (phase === "default" && transport === "sse")) {
      assert.deepEqual([gets, checks, terminals, output.stopReason], [0, 0, 0, "error"]);
      assert.ok(!labels.includes("SSE/recovery"));
      return;
    }
    if (phase === "offline-failed") {
      assert.deepEqual([gets, checks, terminals, output.stopReason], [1, 1, 0, "error"]);
      assert.ok(output.errorMessage?.includes("fixture failed"), "lost original failure");
    } else {
      assert.deepEqual([gets, checks, terminals, output.stopReason, output.usage.totalTokens], [1, 1, 1, "stop", 5]);
    }
    assert.ok(visible === short + suffix, "duplicate or missing visible text");
    assert.equal(labels.filter(l => l === "SSE/recovery").length, 1);
    const diagnostics = formatRecoveryDiagnostics(baseUrl, "fixture").join("\n");
    assert.match(diagnostics, /SSE\/recovery foreground-get attempt=1 cursor=42/);
    assert.ok(diagnostics.includes(phase === "offline-failed" ? "outcome=failed" : "outcome=completed"));
    if (transport === "auto") assert.ok(diagnostics.includes("fallback=websocket→sse"));
    assert.ok(![diagnostics, ...logs].some(s => s.includes(proof) || s.includes("fixture-key")), "diagnostic leak");
  });
}
