import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { catalogScope, createOpenAIApiProvider, warmCatalogDeadline, type GatewayModel } from "../index.ts";

const stored: GatewayModel = {
  id: "stored-model",
  name: "stored-model",
  provider: "openai-api-extension",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64000,
  maxTokens: 8192,
};

test("warm catalog deadline uses the earlier of 15 seconds and the caller deadline", () => {
  assert.equal(warmCatalogDeadline(1_000), 16_000);
  assert.equal(warmCatalogDeadline(1_000, 3_000), 3_000);
  assert.equal(warmCatalogDeadline(1_000, 30_000), 16_000);
});

async function listen(handler: (response: import("node:http").ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    handler(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { requests, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

function forced(baseUrl: string, signal: AbortSignal) {
  const persists: Array<{ checkedAt?: number } | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const task = provider.refreshModels!({
    credential: { type: "api_key", key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
    stored: { models: [stored], checkedAt: 10, etag: '"old"', scope: catalogScope(baseUrl, "test-key") },
    allowNetwork: true,
    force: true,
    signal,
    publish: async (publication: { persist?: { checkedAt?: number }; update?: () => void }) => {
      persists.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  return { provider, persists, task };
}

test("a stalled header or body fails the forced refresh and keeps the old check time", async () => {
  const stalls = [
    (_response: import("node:http").ServerResponse) => undefined,
    (response: import("node:http").ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
    },
  ];
  for (const stall of stalls) {
    const server = await listen(stall);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40);
    try {
      const result = forced(server.baseUrl, controller.signal);
      await assert.rejects(result.task);
      assert.equal(result.provider.getModels()[0]?.id, "stored-model");
      assert.ok(result.persists.every((entry) => entry?.checkedAt === undefined));
    } finally {
      clearTimeout(timer);
      controller.abort();
      server.close();
    }
  }
});

test("equivalent refreshes share one request and cancelling one leaves the other running", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = await listen((response) => {
    void gate.then(() => {
      response.writeHead(200, { "content-type": "application/json", etag: '"same"' });
      response.end(JSON.stringify({ models: [{ slug: "same-model", context_window: 1000, max_tokens: 100 }] }));
    });
  });
  const first = new AbortController();
  const second = new AbortController();
  const persists: Array<{ checkedAt?: number; models?: readonly { id: string }[] } | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const call = (signal: AbortSignal) => provider.refreshModels!({
    credential: { type: "api_key", key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: server.baseUrl } },
    stored: { models: [stored], checkedAt: 10, etag: '"old"', scope: catalogScope(server.baseUrl, "test-key") },
    allowNetwork: true,
    force: true,
    signal,
    publish: async (publication: { persist?: { checkedAt?: number; models?: readonly { id: string }[] }; update?: () => void }) => {
      persists.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  try {
    const leading = call(first.signal);
    const following = call(second.signal);
    const started = Date.now();
    while (server.requests.length === 0 && Date.now() - started < 500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(server.requests.length, 1);
    first.abort();
    release();
    await assert.rejects(leading);
    await following;
    assert.equal(server.requests.length, 1);
    assert.equal(provider.getModels()[0]?.id, "same-model");
  } finally {
    release();
    first.abort();
    second.abort();
    server.close();
  }
});
