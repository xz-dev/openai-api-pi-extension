import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, test } from "node:test";
import { WebSocketServer } from "ws";
import { createOpenAIApiProvider } from "../index.ts";
import { listen, loopbackTls, startHttpProxy } from "../packages/transport/test/fixtures/loopback-proxy.ts";
import { closeResponsesWebSockets } from "../src/responses-websocket-fetch.ts";
import { readJsonBody } from "./fixtures/wire-decode.ts";

const servers: Array<Server | WebSocketServer> = [];

afterEach(async () => {
  closeResponsesWebSockets();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

const BIG = `compress me ${"payload ".repeat(300)}`;

function model(baseUrl: string) {
  return {
    id: "mock-gpt",
    name: "Mock GPT",
    provider: "openai-api-extension",
    api: "openai-responses" as const,
    baseUrl,
    reasoning: false,
    input: ["text"] as Array<"text" | "image">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

function sseEvents(id: string) {
  const message = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }] };
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: message },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id, status: "completed", output: [message],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

function assertUpload(body: unknown) {
  assert.equal((body as { model: string }).model, "mock-gpt");
  assert.deepEqual((body as { input: unknown }).input,
    [{ role: "user", content: [{ type: "input_text", text: BIG }] }]);
}

// Compress only at the final HTTP send.
test("direct SSE request compresses the JSON body on the wire", async () => {
  const bodies: unknown[] = [];
  const encodings: Array<string | undefined> = [];
  const labels: Array<string | undefined> = [];
  const http = createServer(async (request, response) => {
    encodings.push(request.headers["content-encoding"]);
    bodies.push(await readJsonBody(request));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of sseEvents("resp_sse_compressed")) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  servers.push(http);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const output = await createOpenAIApiProvider().streamSimple(
    model(`http://127.0.0.1:${address.port}/v1`),
    { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
    { apiKey: "compress-key", transport: "sse", sessionId: "sse-compress", onTransport: (label) => { labels.push(label); } },
  ).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(bodies.length, 1);
  assert.deepEqual(encodings, ["zstd"]);
  assertUpload(bodies[0]);
  assert.deepEqual(labels, ["SSE Zstd"]);
});

for (const secure of [false, true]) {
test(`scoped HTTP proxy keeps caller fetch and compresses ${secure ? "HTTPS/SSE" : "HTTP/SSE"} exactly once on the wire`, async (t) => {
  const originalCa = getCACertificates("default");
  if (secure) {
    setDefaultCACertificates([loopbackTls.cert, ...originalCa]);
    t.after(() => setDefaultCACertificates(originalCa));
  }
  const uploads: Array<{ encoding: string | undefined; body: unknown }> = [];
  const sse: import("node:http").RequestListener = async (request, response) => {
    uploads.push({ encoding: request.headers["content-encoding"], body: await readJsonBody(request) });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of sseEvents("resp_sse_proxy")) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  };
  const origin = await listen(secure ? createHttpsServer(loopbackTls, sse) : createServer(sse), secure ? "https" : "http");
  t.after(origin.close);
  const proxy = await startHttpProxy();
  t.after(proxy.close);
  let calls = 0;
  const output = await createOpenAIApiProvider().streamSimple(
    model(`${origin.url}/v1`),
    { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
    { apiKey: "compress-key", transport: "sse", env: { HTTP_PROXY: proxy.url, no_proxy: "never.invalid" },
      fetch: (input, init) => { calls++; return globalThis.fetch(input, init); } },
  ).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(calls, 1);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].encoding, "zstd");
  assertUpload(uploads[0].body);
  assert.deepEqual(proxy.forwarded.map(({ url }) => url), secure ? [] : [`${origin.url}/v1/responses`]);
  assert.deepEqual(proxy.tunnels, secure ? [new URL(origin.url).host] : []);
});
}

for (const [secure, setting] of [[false, "ws_proxy"], [true, "WSS_PROXY"], [true, "HTTP_PROXY"], [false, "PAC"]] as const) {
  test(`${secure ? "WSS" : "WS"} honors scoped proxy (${setting}), bypass and socket reuse boundaries`, async (t) => {
    const originalCa = getCACertificates("default");
    if (secure) {
      setDefaultCACertificates([loopbackTls.cert, ...originalCa]);
      t.after(() => setDefaultCACertificates(originalCa));
    }
    const server = secure ? createHttpsServer(loopbackTls) : createServer();
    const wss = new WebSocketServer({ server, perMessageDeflate: true });
    servers.push(wss);
    const origin = await listen(server, secure ? "https" : "http");
    t.after(origin.close);
    const proxy = await startHttpProxy();
    t.after(proxy.close);
    let upgrades = 0;
    const frames: unknown[] = [];
    wss.on("connection", (socket, request) => {
      upgrades++;
      assert.equal(request.headers["content-encoding"], undefined);
      assert.match(socket.extensions, /permessage-deflate/);
      socket.on("message", (raw) => {
        frames.push(JSON.parse(String(raw)));
        for (const event of sseEvents(`resp_ws_proxy_${frames.length}`)) socket.send(JSON.stringify(event));
      });
    });
    const provider = createOpenAIApiProvider();
    const context = { messages: [{ role: "user" as const, content: BIG, timestamp: 1 }] };
    const authority = new URL(origin.url).host;
    const proxySelection = setting === "PAC"
      ? { WS_PROXY: `pac+data:,${encodeURIComponent(`function FindProxyForURL(url) { return url.includes(":${new URL(origin.url).port}/") ? "PROXY ${new URL(proxy.url).host}" : "DIRECT"; }`)}` }
      : { [setting]: proxy.url };
    for (const noProxy of ["never.invalid", authority, "never.invalid"]) {
      const output = await provider.streamSimple(model(`${origin.url}/v1`), context, {
        apiKey: "compress-key", transport: "websocket-cached", sessionId: `ws-scoped-${setting}`,
        env: { ...proxySelection, NO_PROXY: noProxy },
      }).result();
      assert.equal(output.stopReason, "stop", output.errorMessage);
    }
    assert.equal(upgrades, 2);
    assert.deepEqual(proxy.tunnels, [authority]);
    assert.equal(frames.length, 3);
    assertUpload(frames[0]);
  });
}

// auto -> SSE fallback path goes through the same wrapped final sender.
for (const acceptedEncoding of ["zstd", "gzip", undefined]) {
test(`auto SSE fallback labels the final upload encoding: ${acceptedEncoding ?? "identity"}`, async () => {
  const encodings: Array<string | undefined> = [];
  const labels: Array<string | undefined> = [];
  let generations = 0;
  const http = createServer(async (request, response) => {
    encodings.push(request.headers["content-encoding"]);
    const body = await readJsonBody(request);
    if (request.headers["content-encoding"] !== acceptedEncoding) {
      response.writeHead(415, { "accept-encoding": acceptedEncoding ?? "identity" }).end();
      return;
    }
    assertUpload(body);
    generations++;
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of sseEvents("resp_fallback_compressed")) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  // Fail before admission: an admitted durable request must not replay over SSE.
  http.on("upgrade", (_request, socket) => socket.destroy());
  servers.push(http);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const provider = createOpenAIApiProvider();
  const ask = () => provider.streamSimple(
    model(`http://127.0.0.1:${address.port}/v1`),
    { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
    { apiKey: "compress-key", transport: "auto", sessionId: "auto-compress", maxRetries: 0, websocketConnectTimeoutMs: 500,
      onTransport: (label: string | undefined) => { labels.push(label); } },
  ).result();
  for (let i = 0; i < 3; i++) assert.equal((await ask()).stopReason, "error");
  const output = await ask();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.deepEqual(encodings, acceptedEncoding === "zstd" ? ["zstd"]
    : acceptedEncoding === "gzip" ? ["zstd", "gzip"] : ["zstd", "gzip", "deflate", "br", undefined]);
  assert.equal(generations, 1);
  assert.deepEqual(labels, [acceptedEncoding === "zstd" ? "SSE Zstd" : acceptedEncoding === "gzip" ? "SSE gzip" : "SSE"]);
});
}

// HTTP content-encoding applies only to the HTTP upload; the JSON payload the
// bridge sends over WS stays plain JSON (this says nothing about negotiated
// WS frame compression — only that the application payload is uncompressed).
test("websocket path sends plain JSON payloads without HTTP encoding", async () => {
  const frames: unknown[] = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(wss);
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  wss.on("connection", (socket, request) => {
    assert.equal(request.headers["content-encoding"], undefined);
    socket.on("message", (raw) => {
      frames.push(JSON.parse(String(raw)));
      for (const event of sseEvents("resp_ws_plain")) socket.send(JSON.stringify(event));
    });
  });
  const address = wss.address();
  assert.ok(address && typeof address === "object");
  const output = await createOpenAIApiProvider().streamSimple(
    model(`http://127.0.0.1:${address.port}/v1`),
    { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
    { apiKey: "compress-key", transport: "websocket", sessionId: "ws-plain" },
  ).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(frames.length, 1);
  assert.equal((frames[0] as { type?: string }).type, "response.create");
  assertUpload(frames[0]);
});

// Caller-supplied fetch stays the final sender; compression wraps it.
test("caller fetch sees compressed bytes at the final send", async () => {
  const seen: Array<{ encoding: string | null; body: Buffer }> = [];
  const output = await createOpenAIApiProvider().streamSimple(
    model("https://compress-caller.test/v1"),
    { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
    {
      apiKey: "compress-key",
      transport: "sse",
      sessionId: "caller-fetch-compress",
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        seen.push({ encoding: request.headers.get("content-encoding"), body: Buffer.from(await request.arrayBuffer()) });
        const message = { id: "msg_r", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "ok", annotations: [] }] };
        return new Response(
          [
            { type: "response.created", response: { id: "resp_caller" } },
            { type: "response.completed", response: { id: "resp_caller", status: "completed", output: [message],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
          ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
  ).result();
  assert.equal(output.stopReason, "stop", output.errorMessage);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].encoding, "zstd");
  assertUpload(JSON.parse(zstdDecompressSync(seen[0].body).toString("utf8")));
});

for (const supported of [true, false]) {
  test(`WS negotiates actual compressed frames and remembers decline: ${supported}`, async () => {
    const offers: Array<string | undefined> = [];
    const frames: boolean[] = [];
    const http = createServer();
    const wss = new WebSocketServer({ server: http, perMessageDeflate: supported });
    http.on("upgrade", (request, socket) => {
      offers.push(request.headers["sec-websocket-extensions"]);
      socket.once("data", (chunk: Buffer) => frames.push((chunk[0] & 0x40) !== 0));
    });
    wss.on("connection", (socket) => {
      socket.on("message", (data) => {
        assert.equal(JSON.parse(String(data)).type, "response.create");
        for (const event of sseEvents("compression-wire")) socket.send(JSON.stringify(event));
      });
    });
    servers.push(wss, http);
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    assert.ok(address && typeof address === "object");
    for (let turn = 0; turn < 2; turn++) {
      const output = await createOpenAIApiProvider().streamSimple(
        model(`http://127.0.0.1:${address.port}/v1`),
        { messages: [{ role: "user", content: BIG, timestamp: 1 }] },
        { apiKey: "compression-wire-key", transport: "websocket" },
      ).result();
      assert.equal(output.stopReason, "stop", output.errorMessage);
    }
    assert.deepEqual(frames, [supported, supported]);
    assert.match(offers[0] ?? "", /permessage-deflate/);
    if (supported) assert.match(offers[1] ?? "", /permessage-deflate/);
    else assert.equal(offers[1], undefined);
  });
}

for (const credentialHeader of ["Authorization", "cf-aig-authorization"]) {
test(`WS compression identity follows effective ${credentialHeader}, ignoring unused apiKey`, async () => {
  const seen: Array<{ auth?: string; credential?: string; offer?: string }> = [];
  const http = createServer();
  const declined = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const accepted = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  servers.push(http, declined, accepted);
  http.on("upgrade", (request, socket, head) => {
    seen.push({ auth: request.headers.authorization, credential: request.headers[credentialHeader.toLowerCase()],
      offer: request.headers["sec-websocket-extensions"] });
    const wss = seen.length === 1 ? declined : accepted;
    wss.handleUpgrade(request, socket, head, (client) => {
      client.on("message", () => { for (const event of sseEvents(`resp_${seen.length}`)) client.send(JSON.stringify(event)); });
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address(); assert.ok(address && typeof address === "object");
  const provider = createOpenAIApiProvider();
  for (const [apiKey, authorization] of [["unused-a", "Bearer actual-a"], ["unused-b", "Bearer actual-a"], ["unused-b", "Bearer actual-b"]]) {
    const output = await provider.streamSimple(model(`http://127.0.0.1:${address.port}/v1`),
      { messages: [{ role: "user", content: "one", timestamp: 1 }] },
      { apiKey, headers: { [credentialHeader]: authorization }, transport: "websocket", maxRetries: 0 }).result();
    assert.equal(output.stopReason, "stop", output.errorMessage);
  }
  assert.deepEqual(seen.map((entry) => entry.credential), ["Bearer actual-a", "Bearer actual-a", "Bearer actual-b"]);
  assert.deepEqual(seen.map((entry) => entry.auth), credentialHeader === "Authorization"
    ? ["Bearer actual-a", "Bearer actual-a", "Bearer actual-b"] : [undefined, undefined, undefined]);
  assert.match(seen[0].offer ?? "", /permessage-deflate/);
  assert.equal(seen[1].offer, undefined, "same actual credential retains declined floor");
  assert.match(seen[2].offer ?? "", /permessage-deflate/, "new actual credential gets independent negotiation");
});
}
