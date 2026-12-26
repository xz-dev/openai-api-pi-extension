import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { createOpenAIApiProvider, formatCatalogStatus, readCatalogStatus } from "../index.ts";

const KEY = "status-secret-key";

test("provider status records 304, 200, cached fallback and unavailable without another probe", async () => {
  const body = JSON.stringify({ models: [{ slug: "visible", context_window: 64000, max_tokens: 8192 }] });
  let requests = 0;
  let etag = "";
  const server = createServer((request, response) => {
    requests += 1;
    if (requests > 2) {
      response.writeHead(500);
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
  const provider = createOpenAIApiProvider();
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
  assert.equal(formatCatalogStatus(changed).join("\n").includes(KEY), false);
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
  formatCatalogStatus(readCatalogStatus(provider));
  assert.equal(requests, afterChanged + 1, "rendering the status probed the network");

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
  assert.equal(readCatalogStatus(provider, "other-scope").outcome, "unavailable");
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
