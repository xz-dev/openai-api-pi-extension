import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { createOpenAIApiProvider, readCatalogStatus, warmCatalogDeadline, type CatalogStatus } from "../index.ts";

const KEY = "latency-secret-key";
const COLD = JSON.stringify({ models: [{ slug: "cold-model", context_window: 64000, max_tokens: 8192 }] });
const CHANGED = JSON.stringify({ models: [{ slug: "changed-model", context_window: 32000, max_tokens: 4096 }] });

test("isolated catalog matrix records cold, unchanged, changed and interrupted transfers", async () => {
  let requests = 0;
  let coldTag = "";
  const server = createServer((request, response) => {
    requests += 1;
    if (requests === 2 && request.headers["if-none-match"] === coldTag) {
      response.writeHead(304, { etag: coldTag });
      response.end();
      return;
    }
    if (requests === 4) return;
    const body = requests === 1 ? COLD : CHANGED;
    const etag = requests === 1 ? '"cold"' : '"changed"';
    if (requests === 1) coldTag = etag;
    response.writeHead(200, {
      "content-type": "application/json",
      etag,
      "content-length": String(Buffer.byteLength(body)),
    });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const provider = createOpenAIApiProvider();
    const context: {
      stored?: { checkedAt?: number; etag?: string; models?: unknown[] };
      credential: { type: "api_key"; key: string; env: Record<string, string> };
      allowNetwork: true;
      force: true;
      signal: AbortSignal;
      publish: (entry: { persist?: { checkedAt?: number; etag?: string; models?: unknown[] }; update: () => void }) => Promise<boolean>;
    } = {
      credential: { type: "api_key", key: KEY, env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
      allowNetwork: true,
      force: true,
      signal: AbortSignal.timeout(5_000),
      publish: async (entry) => {
        if (entry.persist) context.stored = entry.persist;
        entry.update();
        return true;
      },
    };
    const ids = () => provider.getModels().map((model) => model.id);
    const take = () => {
      const status = readCatalogStatus(provider);
      assert.ok(status.outcome !== "unavailable");
      return status as CatalogStatus;
    };

    await provider.refreshModels!(context as never);
    const cold = take();
    assert.equal(cold.outcome, "200");
    assert.deepEqual(ids(), ["cold-model"]);
    assert.equal(cold.encodedBytes, Buffer.byteLength(COLD));
    assert.equal(typeof cold.compileMs, "number");

    await provider.refreshModels!(context as never);
    const unchanged = take();
    assert.equal(unchanged.outcome, "304");
    assert.deepEqual(ids(), ["cold-model"]);
    assert.equal(unchanged.encodedBytes, 0);
    assert.equal(unchanged.compileMs, null);

    await provider.refreshModels!(context as never);
    const changed = take();
    assert.equal(changed.outcome, "200");
    assert.deepEqual(ids(), ["changed-model"]);
    assert.notEqual(changed.encodedBytes, cold.encodedBytes);
    assert.equal(typeof changed.compileMs, "number");
    const keptAt = changed.checkedAt;

    const stalled = new AbortController();
    const started = Date.now();
    const interrupt = provider.refreshModels!({ ...context, signal: stalled.signal } as never);
    setTimeout(() => stalled.abort(), 40);
    await assert.rejects(interrupt);
    const interruptMs = Date.now() - started;
    assert.ok(interruptMs < 15_000, `interrupt took ${interruptMs}ms`);
    assert.deepEqual(ids(), ["changed-model"]);
    const fallback = take();
    assert.equal(fallback.outcome, "cached");
    assert.equal(fallback.checkedAt, keptAt);
    assert.equal(requests, 4);

    const now = Date.now();
    const callerDeadline = now + 40;
    const sample = ({ outcome, count, encoding, encodedBytes, decodedBytes, headersMs, bodyMs, compileMs, totalMs }: CatalogStatus) =>
      ({ outcome, count, encoding, encodedBytes, decodedBytes, headersMs, bodyMs, compileMs, totalMs });
    console.log(JSON.stringify({
      cold: sample(cold), unchanged: sample(unchanged), changed: sample(changed), fallback: sample(fallback), interruptMs, requests,
      extensionDeadlineMs: warmCatalogDeadline(now, callerDeadline) - now,
      warmCeilingMs: warmCatalogDeadline(now) - now,
    }));
    assert.equal(JSON.stringify({ cold, unchanged, changed, fallback }).includes(KEY), false);
  } finally {
    server.close();
  }
});
