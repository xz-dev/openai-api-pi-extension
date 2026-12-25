// Copy into the installed scratch consumer, then run with Node 22.23+ (see packed-validation.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";

const mode = process.argv[2];
assert.ok(["transport", "sdk", "host", "stock", "old", "new", "legacy", "split"].includes(mode));
const plugin = ["stock", "old", "new", "legacy", "split"].includes(mode);
const packages = JSON.parse(await readFile("package-lock.json", "utf8")).packages;
const historical = ["legacy", "sdk", "host"].includes(mode) && !packages["node_modules/pi-extension-utils"];
const pins = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", historical ? "@xz-dev/ai-transport" : "pi-extension-utils", "openai-api-pi-extension"];
for (const name of pins) {
  const matches = Object.keys(packages).filter((key) => key.endsWith(`/node_modules/${name}`) || key === `node_modules/${name}`);
  const installed = name === pins[0] ? mode !== "transport" : name === pins[1] ? plugin || mode === "host" : name === pins[2] || plugin;
  if (mode === "stock" && name === pins[0]) {
    assert.ok(matches.includes(`node_modules/${name}`));
    for (const key of matches) assert.equal(packages[key].version, packages[`node_modules/${name}`].version);
  } else if (mode === "split" && name === "pi-extension-utils" && !packages["node_modules/@xz-dev/ai-transport"]) {
    // A released fork and a newer plugin can pin distinct transports. The
    // plugin's capability gate must not silently select an older host policy;
    // separate probe caches are acceptable, double encoding is not.
    assert.deepEqual(matches.sort(), [`node_modules/${name}`, `node_modules/openai-api-pi-extension/node_modules/${name}`]);
    assert.notEqual(packages[matches[0]].resolved, packages[matches[1]].resolved);
  } else {
    assert.equal(matches.length, +installed, `installed copies of ${name}`);
  }
}
console.log(mode, process.version, JSON.stringify(Object.fromEntries(pins.flatMap((name) => {
  const p = packages[`node_modules/${name}`];
  return p ? [[name, [p.version, p.resolved, p.integrity]]] : [];
}))));

const keys = ["createRequestCompressionFetch", "getRequestCompressionEncoding", "getWebSocketCompressionPolicy", "getWebSocketCompressionEncoding", "transportLabel"];
const nested = "node_modules/openai-api-pi-extension/node_modules/pi-extension-utils";
const shared = historical ? await import("@xz-dev/ai-transport") : packages[nested]
  ? await import(`./${nested}/${JSON.parse(await readFile(`${nested}/package.json`, "utf8")).exports["./transport"].import}`)
  : await import("pi-extension-utils/transport");
if (!historical) assert.equal(typeof shared.directionalTransportLabel, "function");
const ai = mode === "transport" ? undefined : await import("@earendil-works/pi-ai");
const compat = ai && await import("@earendil-works/pi-ai/compat");
for (const key of keys) {
  assert.equal(typeof shared[key], "function");
  if (mode === "stock") assert.equal(ai[key], undefined, key);
  else if (ai) {
    assert.equal(typeof ai[key], "function", key);
    assert.equal(compat[key], ai[key], key);
    if (historical || (mode === "new" && !packages["node_modules/@xz-dev/ai-transport"])) {
      assert.equal(ai[key], shared[key], key);
    }
  }
}
const hostCapable = !!ai && mode !== "stock" && keys.every((key) => typeof ai[key] === "function")
  && typeof ai.directionalTransportLabel === "function";
const policy = hostCapable || mode === "legacy" ? ai : shared;
const up = mode === "legacy" ? "" : "↑";
const frames = mode === "legacy" ? "" : "⇄";
const wire = [];
const text = "Packed compression loopback with exact text café 雪. ".repeat(160).trimEnd();
const message = { type: "message", id: "msg_matrix", role: "assistant", status: "completed", content: [{ type: "output_text", text: "matrix-ok", annotations: [] }] };
const events = [
  { type: "response.created", response: { id: "resp_matrix" } },
  { type: "response.output_item.added", output_index: 0, item: message },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "matrix-ok" },
  { type: "response.output_item.done", output_index: 0, item: message },
  { type: "response.completed", response: { id: "resp_matrix", status: "completed", output: [message], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } },
];
const server = createServer(async (request, response) => {
  const encoding = request.headers["content-encoding"] ?? null;
  const key = request.headers.authorization;
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  try {
    const decode = { zstd: zstdDecompressSync, gzip: gunzipSync }[encoding];
    const body = JSON.parse((decode ? decode(raw) : raw).toString("utf8"));
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/responses");
    wire.push({ encoding, body });
    if (key === "Bearer reject" && encoding === "zstd") {
      response.writeHead(415).end("unsupported content-encoding");
    } else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
    }
  } catch (error) {
    wire.push({ encoding, decodeError: error.message });
    response.writeHead(400).end("single-decode check failed");
  }
});
let ws;
if (plugin) {
  const { WebSocketServer } = await import("ws");
  ws = new WebSocketServer({ server, perMessageDeflate: true });
  ws.on("connection", (socket, request) => socket.on("message", (raw) => {
    const { type, ...body } = JSON.parse(raw.toString());
    assert.equal(type, "response.create");
    assert.equal(request.headers["content-encoding"], undefined);
    wire.push({ encoding: socket.extensions, body });
    for (const event of events) socket.send(JSON.stringify(event));
  }));
}
await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const url = `${baseUrl}/responses`;
const model = { id: "matrix", name: "Matrix", provider: plugin ? "openai-api-extension" : "matrix", api: "openai-responses", baseUrl,
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 };
const context = { messages: [{ role: "user", content: text, timestamp: 1 }] };
const init = (key, body) => ({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
const probe = async (name, key, encoding, expectedProbes) => {
  const attempts = [];
  const body = { text };
  const response = await policy.createRequestCompressionFetch(fetch, (codec) => attempts.push(codec))(url, init(key, body));
  assert.equal(response.status, 200);
  await response.text();
  const label = policy.transportLabel("SSE", policy.getRequestCompressionEncoding(response));
  assert.equal(label, encoding === "zstd" ? "SSE Zstd" : "SSE gzip");
  assert.deepEqual(wire.splice(0), [{ encoding, body }]);
  assert.deepEqual(attempts, expectedProbes);
  console.log(name, [encoding], label, "probe callbacks", attempts);
};
const send = async (name, stream, apiKey, encodings, labels, extra = {}) => {
  let payload;
  const seen = [];
  const response = await stream(model, context, { apiKey, maxRetries: 0, transport: "sse", maxTokens: 256,
    onPayload: (body) => { payload = JSON.parse(JSON.stringify(body)); }, onTransport: (label) => seen.push(label), ...extra }).result();
  assert.equal(response.stopReason, "stop", response.errorMessage);
  assert.equal(response.content.find((item) => item.type === "text")?.text, "matrix-ok");
  assert.ok(payload);
  assert.deepEqual(wire.splice(0), encodings.map((encoding) => ({ encoding, body: payload })));
  assert.deepEqual(seen, labels);
  console.log(name, encodings, seen);
};
try {
  if (mode === "transport") {
    await probe("standalone helper first success", "first", "zstd", ["zstd"]);
    const wsPolicy = await shared.getWebSocketCompressionPolicy(url.replace(/^http/, "ws"), {});
    assert.ok(wsPolicy.perMessageDeflate);
    wsPolicy.recordNegotiated("permessage-deflate; client_no_context_takeover");
    assert.equal(shared.transportLabel("WS/full", shared.getWebSocketCompressionEncoding("permessage-deflate")), "WS/full DEFLATE");
  } else if (plugin) {
    const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
    const entry = resolve(`node_modules/openai-api-pi-extension/${JSON.parse(await readFile("node_modules/openai-api-pi-extension/package.json", "utf8")).pi.extensions[0]}`);
    const agentDir = resolve("agent");
    await mkdir(agentDir, { recursive: true });
    const loaded = await discoverAndLoadExtensions([entry], process.cwd(), agentDir);
    assert.deepEqual(loaded.errors, []);
    const [{ provider }] = loaded.runtime.pendingNativeProviderRegistrations;
    assert.equal(provider.id, model.provider);
    await send("loaded plugin HTTP first success", provider.streamSimple, "first", ["zstd"], [`SSE ${up}Zstd`]);
    await send("loaded plugin HTTP 415", provider.streamSimple, "reject", ["zstd", "gzip"], [`SSE ${up}gzip`]);
    await send("loaded plugin HTTP same scope", provider.streamSimple, "reject", ["gzip"], [`SSE ${up}gzip`]);
    await probe("selected helper same scope", "reject", "gzip", []);
    await probe("selected helper different credential", "other", "zstd", ["zstd"]);
    await send("loaded plugin WS first success", provider.streamSimple, "ws", ["permessage-deflate"], [`WS/full ${frames}DEFLATE`], { transport: "websocket" });
  } else if (mode === "sdk") {
    await send("standalone SDK first success", compat.streamSimple, "first", ["zstd"], ["SSE try Zstd", "SSE Zstd"]);
    await send("standalone SDK 415", compat.streamSimple, "reject", ["zstd", "gzip"], ["SSE try Zstd", "SSE try gzip", "SSE gzip"]);
    await probe("SDK public helper same scope", "reject", "gzip", []);
    await probe("SDK public helper different credential", "other", "zstd", ["zstd"]);
    await send("standalone SDK injected plain JSON", compat.streamSimple, "injected", [null], ["SSE"], { fetch: async (input, options) => {
      const request = new Request(input, options);
      assert.equal(request.headers.get("content-encoding"), null);
      assert.ok(JSON.stringify(await request.clone().json()).includes(text));
      return fetch(request);
    } });
  } else {
    const agentDir = resolve("agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(resolve(agentDir, "settings.json"), JSON.stringify({ transport: "sse" }));
    await writeFile(resolve(agentDir, "models.json"), JSON.stringify({ providers: { matrix: { baseUrl, api: model.api, apiKey: "dummy-matrix-key", models: [{ ...model }] } } }));
    const run = promisify(execFile)(process.execPath, ["node_modules/.bin/pi", "--offline", "--no-extensions", "--no-session", "--no-tools", "--mode", "json", "--print", "--model", "matrix/matrix", text], {
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, HOME: agentDir }, timeout: 20000,
    });
    run.child.stdin.end();
    const { stdout } = await run;
    const cliEvents = stdout.trim().split("\n").map(JSON.parse);
    assert.ok(cliEvents.some((event) => event.type === "message_end" && event.message?.stopReason === "stop" && event.message?.content?.some((item) => item.text === "matrix-ok")), stdout);
    assert.equal(wire.length, 1);
    const [{ encoding, body }] = wire.splice(0);
    assert.equal(encoding, "zstd");
    assert.equal(body.model, "matrix");
    assert.deepEqual(body.input.find((item) => item.role === "user").content, [
      { type: "input_text", text: "[Pi source: command-line input; human authorship unverified.]" },
      { type: "input_text", text },
    ]);
    console.log("packed Pi CLI without plugin first success", [encoding]);
  }
  const bad = init("negative", { text });
  const doubled = zstdCompressSync(zstdCompressSync(Buffer.from(bad.body)));
  const response = await fetch(url, { ...bad, headers: { ...bad.headers, "content-encoding": "zstd" }, body: doubled });
  assert.equal(response.status, 400);
  await response.text();
  const [rejected] = wire.splice(0);
  assert.equal(rejected.encoding, "zstd");
  assert.ok(rejected.decodeError, "expected the single JSON decode to fail, not an unrelated HTTP error");
  console.log("negative control: double content encoding rejected by the same single-decode assertion");
} finally {
  if (ws) {
    for (const socket of ws.clients) socket.terminate();
    await new Promise((closed) => ws.close(closed));
  }
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
}
