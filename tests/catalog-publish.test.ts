import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { catalogScope, createOpenAIApiProvider, type GatewayModel } from "../index.ts";

const previous: GatewayModel = {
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

function catalog(slug: string): string {
  return JSON.stringify({ models: [{ slug, context_window: 1000, max_tokens: 100 }] });
}

async function listen(handler: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

function run(baseUrl: string, key = "test-key") {
  const persists: Array<{ models?: readonly { id: string }[]; checkedAt?: number; etag?: string } | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const task = provider.refreshModels!({
    credential: { type: "api_key", key, env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
    stored: { models: [previous], checkedAt: 10, etag: '"old"', scope: catalogScope(baseUrl, key) },
    allowNetwork: true,
    force: true,
    signal: new AbortController().signal,
    publish: async (publication: { persist?: { models: readonly { id: string }[]; checkedAt?: number; etag?: string }; update?: () => void }) => {
      persists.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  return { provider, persists, task };
}

test("a validated 200 publishes the new models, validator and check time together", async () => {
  const server = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", etag: '"next"' });
    response.end(catalog("next-model"));
  });
  try {
    const result = run(server.baseUrl);
    await result.task;
    const saved = result.persists.at(-1);
    assert.equal(saved?.models?.[0]?.id, "next-model");
    assert.equal(saved?.etag, '"next"');
    assert.ok((saved?.checkedAt ?? 0) > 10);
    assert.equal(result.provider.getModels()[0]?.id, "next-model");
  } finally {
    server.close();
  }
});

test("a complete 200 without an ETag clears the old validator", async () => {
  const server = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(catalog("bare-model"));
  });
  try {
    const result = run(server.baseUrl);
    await result.task;
    const saved = result.persists.at(-1);
    assert.equal(saved?.models?.[0]?.id, "bare-model");
    assert.equal(saved?.etag, undefined);
    assert.equal(Object.hasOwn(saved ?? {}, "etag"), false);
  } finally {
    server.close();
  }
});

test("invalid JSON, a failed catalog entry and a partial body do not publish", async () => {
  const cases = [
    (response: import("node:http").ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{");
    },
    (response: import("node:http").ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"models":[{}]}');
    },
    (response: import("node:http").ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      response.end("{");
    },
  ];
  for (const fail of cases) {
    const server = await listen((_request, response) => fail(response));
    try {
      const result = run(server.baseUrl);
      await assert.rejects(result.task);
      assert.equal(result.persists.at(-1)?.checkedAt, undefined);
      assert.equal(result.provider.getModels()[0]?.id, "stored-model");
    } finally {
      server.close();
    }
  }
});

test("a late response from the previous scope does not replace the current catalog", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = await listen((_request, response) => {
    void gate.then(() => {
      response.writeHead(200, { "content-type": "application/json", etag: '"late"' });
      response.end(catalog("late-model"));
    });
  });
  const second = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", etag: '"current"' });
    response.end(catalog("current-model"));
  });
  const persists: Array<{ models?: readonly { id: string }[]; etag?: string } | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const publish = async (publication: { persist?: { models: readonly { id: string }[]; etag?: string }; update?: () => void }) => {
    persists.push(publication.persist);
    publication.update?.();
    return true;
  };
  const storedFor = (baseUrl: string, key: string) => ({ models: [previous], checkedAt: 10, etag: '"old"', scope: catalogScope(baseUrl, key) });
  try {
    const late = provider.refreshModels!({
      credential: { type: "api_key", key: "old-key", env: { OPENAI_API_EXTENSION_BASE_URL: first.baseUrl } },
      stored: storedFor(first.baseUrl, "old-key"), allowNetwork: true, force: true, signal: new AbortController().signal, publish,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const current = provider.refreshModels!({
      credential: { type: "api_key", key: "new-key", env: { OPENAI_API_EXTENSION_BASE_URL: second.baseUrl } },
      stored: storedFor(second.baseUrl, "new-key"), allowNetwork: true, force: true, signal: new AbortController().signal, publish,
    });
    await current;
    release();
    await late;
    assert.equal(provider.getModels()[0]?.id, "current-model");
    assert.equal(persists.at(-1)?.etag, '"current"');
  } finally {
    release();
    first.close();
    second.close();
  }
});
