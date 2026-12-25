import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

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
      response.end("no");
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
  const changed = readCatalogStatus();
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
  const cached = readCatalogStatus();
  assert.equal(cached.outcome, "304");
  if (cached.outcome !== "304") return;
  assert.equal(cached.encodedBytes, 0);
  assert.equal(cached.count, 1);
  assert.match(formatCatalogStatus(cached).join("\n"), /Body: skipped/);
  assert.match(formatCatalogStatus(cached).join("\n"), /Compile: skipped/);
  assert.equal(requests, afterChanged + 1);
  const persistedAt = context.stored?.checkedAt;
  formatCatalogStatus(readCatalogStatus());
  assert.equal(requests, afterChanged + 1, "rendering the status probed the network");

  await assert.rejects(provider.refreshModels!(context as never));
  const fallback = readCatalogStatus();
  assert.equal(fallback.outcome, "cached");
  if (fallback.outcome !== "cached") return;
  assert.equal(fallback.checkedAt, persistedAt);
  assert.equal(fallback.count, 1);
  assert.equal(readCatalogStatus("other-scope").outcome, "unavailable");
  } finally {
    server.close();
  }
});
