import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import extension, { createOpenAIApiProvider, formatCatalogStatus, readCatalogStatus } from "../index.ts";

const KEY = "status-secret-key";

test("provider status distinguishes validation, offline restore, cancellation and failures without another probe", async () => {
  const body = JSON.stringify({ models: [{ slug: "visible", context_window: 64000, max_tokens: 8192 }] });
  let requests = 0;
  let etag = "";
  let interrupt: (() => void) | undefined;
  let failureStatus = 500;
  const server = createServer((request, response) => {
    requests += 1;
    if (interrupt) return interrupt();
    if (requests > 2) {
      response.writeHead(failureStatus);
      response.end(`private body ${KEY} proxyUser:privatePassword`);
      return;
    }
    if (request.headers["if-none-match"] === etag && etag) {
      response.writeHead(304, { etag });
      response.end();
      return;
    }
    etag = '"catalog-status"';
    response.writeHead(200, { "content-type": "application/json", etag, "content-length": String(Buffer.byteLength(body)) });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  let provider!: ReturnType<typeof createOpenAIApiProvider>;
  let info!: (args: string, ctx: never) => Promise<void>;
  const register = () => extension({
    on() {},
    registerProvider(value: typeof provider) { provider = value; },
    registerCommand(name: string, command: { handler: typeof info }) {
      if (name === "provider-info") info = command.handler;
    },
  } as never, { metadataCommands: { automaticState: { started: true } } });
  await register();
  const render = async (apiKey = KEY, severity = "info") => {
    let text = "";
    let level: string | undefined;
    const before = requests;
    await info("", {
      hasUI: true, cwd: process.cwd(), isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => "fixture" },
      modelRegistry: { getProviderAuth: async () => ({ auth: { baseUrl, apiKey } }) },
      ui: { notify(message: string, type: string) { text = message; level = type; } },
    } as never);
    assert.equal(requests, before);
    assert.equal(level, severity);
    assert.doesNotMatch(text, /private body|status-secret-key|privatePassword|catalog-status|visible/);
    return text;
  };
  const context: {
    stored?: { checkedAt?: number; etag?: string };
    credential: { type: "api_key"; key: string; env: Record<string, string> };
    allowNetwork: true;
    force: true;
    signal: AbortSignal;
    publish: (entry: { persist?: { checkedAt?: number; etag?: string }; update: () => void }) => Promise<boolean>;
  } = {
    credential: { type: "api_key", key: KEY, env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
    allowNetwork: true,
    force: true,
    signal: AbortSignal.timeout(5000),
    publish: async (entry) => {
      if (entry.persist) context.stored = entry.persist;
      entry.update();
      return true;
    },
  };
  await provider.refreshModels!(context as never);
  const changed = readCatalogStatus(provider);
  assert.equal(changed.outcome, "200");
  if (changed.outcome !== "200") return;
  assert.equal(changed.encodedBytes, Buffer.byteLength(body));
  assert.equal(changed.decodedBytes, Buffer.byteLength(body));
  assert.equal(changed.count, 1);
  assert.equal(changed.etag, true);
  assert.equal(typeof changed.compileMs, "number");
  assert.match(await render(), /Catalog: 200\nSource: network; stage: complete/);
  const afterChanged = requests;

  await provider.refreshModels!(context as never);
  const cached = readCatalogStatus(provider);
  assert.equal(cached.outcome, "304");
  if (cached.outcome !== "304") return;
  assert.equal(cached.encodedBytes, 0);
  assert.equal(cached.count, 1);
  assert.match(formatCatalogStatus(cached).join("\n"), /Body: skipped/);
  assert.match(formatCatalogStatus(cached).join("\n"), /Compile: skipped/);
  assert.equal(requests, afterChanged + 1);
  const persistedAt = context.stored?.checkedAt;
  assert.match(await render(), /Catalog: 304[\s\S]*Encoded bytes: 0[\s\S]*Compile: skipped/);
  assert.equal(requests, afterChanged + 1, "rendering the status probed the network");

  // A new registration knows only the persisted snapshot until a refresh runs.
  await register();
  await provider.refreshModels!({ ...context, allowNetwork: false } as never);
  const offline = await render();
  assert.match(offline, /Connection: not checked \(offline snapshot\)/);
  assert.match(offline, /Catalog: cached\nSource: snapshot; stage: offline\nLast attempt: none \(offline\)/);
  assert.equal(requests, afterChanged + 1);

  for (const timeout of [false, true]) {
    const controller = new AbortController();
    interrupt = () => controller.abort(timeout ? new DOMException("deadline", "TimeoutError") : undefined);
    await assert.rejects(provider.refreshModels!({ ...context, signal: controller.signal } as never));
    interrupt = undefined;
    const message = await render(KEY, timeout ? "error" : "info");
    assert.match(message, /Catalog: cached\nSource: snapshot; stage: headers/);
    assert.ok(message.includes(`Last validation: ${new Date(persistedAt!).toISOString()}\nModels: 1`));
    if (timeout) {
      assert.match(message, /Connection: ✗ failed[\s\S]*Reason: timeout/);
    } else {
      assert.match(message, /Connection: not verified \(catalog refresh cancelled\)/);
      assert.doesNotMatch(message, /✗ failed|✓ connected|API key valid|Reason:/);
    }
  }

  await assert.rejects(provider.refreshModels!(context as never));
  const fallback = readCatalogStatus(provider);
  assert.equal(fallback.outcome, "cached");
  if (fallback.outcome !== "cached") return;
  assert.equal(fallback.checkedAt, persistedAt);
  assert.equal(fallback.count, 1);
  assert.equal(fallback.failure, "HTTP 500");
  assert.equal(fallback.source, "snapshot");
  assert.equal(fallback.stage, "headers");
  assert.doesNotMatch(JSON.stringify(fallback), /private body|status-secret-key|privatePassword|catalog-status/);
  assert.match(await render(KEY, "error"), /Connection: ✗ failed[\s\S]*Catalog: cached[\s\S]*stage: headers[\s\S]*Reason: HTTP 500/);
  assert.match(await render("rotated"), /Catalog: unavailable\nModels: 0/);
  context.credential.key = "rotated";
  await assert.rejects(provider.refreshModels!(context as never), /HTTP 500/);
  assert.match(await render("rotated", "error"), /Catalog: unavailable[\s\S]*Last validation: unknown[\s\S]*Models: 0[\s\S]*Encoded bytes: unknown/);
  assert.equal(readCatalogStatus(provider, fallback.scope).outcome, "unavailable");
  failureStatus = 401;
  context.credential.key = KEY;
  await assert.rejects(provider.refreshModels!(context as never), /HTTP 401/);
  assert.match(await render(KEY, "error"), /Connection: ✗ failed[\s\S]*Models: 0[\s\S]*Reason: HTTP 401/);
  assert.equal(readCatalogStatus(createOpenAIApiProvider(), fallback.scope).outcome, "unavailable");
  } finally {
    server.close();
  }
});

test("gzip metrics distinguish unknown transfer size from decoded bytes and reject raw diagnostic fields", async (t) => {
  const body = JSON.stringify({ models: [{ slug: "hidden-body", context_window: 64000, max_tokens: 8192 }] });
  const compressed = gzipSync(body);
  let calls = 0;
  const server = createServer((_req, res) => {
    ++calls;
    res.writeHead(200, { "content-encoding": "gzip", etag: '"private-tag"',
      ...(calls === 1 ? { "content-length": compressed.length } : { "transfer-encoding": "chunked" }) });
    res.end(compressed);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const provider = createOpenAIApiProvider();
  for (const size of [compressed.length, null]) {
    await provider.refreshModels!({
      credential: { type: "api_key", key: KEY, env: { OPENAI_API_EXTENSION_BASE_URL: `http://127.0.0.1:${addr.port}/v1` } },
      signal: AbortSignal.timeout(5000), force: true, allowNetwork: true,
      publish: async (p: { update(): void }) => { p.update(); return true; },
    } as never);
    const status = readCatalogStatus(provider);
    assert.ok("scope" in status);
    assert.equal(status.encoding, "gzip");
    assert.equal(status.encodedBytes, size);
    assert.equal(status.decodedBytes, Buffer.byteLength(body));
    const text = formatCatalogStatus(status).join("\n");
    assert.match(text, /Last attempt: \d/);
    assert.match(text, /Last validation: \d/);
    assert.doesNotMatch(text, /hidden-body|private-tag|status-secret-key/);
    if (size === null) assert.match(text, /Encoded bytes: unknown/);
  }
});
