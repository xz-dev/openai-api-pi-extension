import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { catalogScope, createOpenAIApiProvider, type GatewayModel } from "../index.ts";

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

async function heldCatalog() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    void gate.then(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ slug: "fresh-model", context_window: 1000, max_tokens: 100 }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { requests, release, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

function context(baseUrl: string, allowNetwork: boolean, storedModels?: readonly GatewayModel[]) {
  const controller = new AbortController();
  return {
    controller,
    value: {
      credential: { type: "api_key" as const, key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
      stored: storedModels ? { models: storedModels, checkedAt: 10, etag: '"old"', scope: catalogScope(baseUrl, "test-key") } : undefined,
      allowNetwork,
      signal: controller.signal,
      publish: async (publication: { update?: () => void }) => {
        publication.update?.();
        return true;
      },
    },
  };
}

test("warm listing finishes from the stored snapshot while the catalog response stays open", async () => {
  const server = await heldCatalog();
  const provider = createOpenAIApiProvider([]);
  const refresh = context(server.baseUrl, true, [stored]);
  const started = Date.now();
  try {
    await provider.refreshModels!(refresh.value);
    assert.ok(Date.now() - started < 200);
    assert.deepEqual(provider.getModels(), [stored]);
    const wait = Date.now();
    while (server.requests.length === 0 && Date.now() - wait < 500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(server.requests.length, 1);
  } finally {
    refresh.controller.abort();
    server.release();
    server.close();
  }
});

test("offline listing restores the snapshot and sends no catalog request", async () => {
  const server = await heldCatalog();
  const provider = createOpenAIApiProvider([]);
  const refresh = context(server.baseUrl, false, [stored]);
  await provider.refreshModels!(refresh.value);
  assert.deepEqual(provider.getModels(), [stored]);
  assert.deepEqual(server.requests, []);
  server.release();
  server.close();
});

test("a cold catalog failure stays visible and does not publish an empty catalog", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(500).end("nope");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const provider = createOpenAIApiProvider([]);
  const refresh = context(`http://127.0.0.1:${port}/v1`, true);
  await assert.rejects(provider.refreshModels!(refresh.value));
  assert.deepEqual(provider.getModels(), []);
  server.close();
});

test("cold transport failures report only the stage, failure and retry advice", async (t) => {
  const secret = "https://private.example/test-key";
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError(secret, { cause: Object.assign(new Error(secret), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
  });
  const notices: string[] = [];
  const provider = createOpenAIApiProvider([], (message) => notices.push(message));
  const refresh = context("https://gateway.example/v1", true);
  const check = async (failure: string) => {
    const message = `Model discovery ${failure}; no compatible cached catalog. Retry pi --refresh --list-models.`;
    await assert.rejects(provider.refreshModels!(refresh.value), { message });
    assert.deepEqual(notices.splice(0), [message]);
    assert.deepEqual(provider.getModels(), []);
  };
  await check("timed out (headers, UND_ERR_HEADERS_TIMEOUT)");
  fetch.mock.mockImplementation(async () => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException(secret, "AbortError")); },
  })));
  await check("failed due to a transport interruption (body)");
  fetch.mock.mockImplementation(async () => {
    await Promise.resolve();
    refresh.controller.abort();
    throw new DOMException(secret, "AbortError");
  });
  await assert.rejects(provider.refreshModels!(refresh.value), { name: "AbortError" });
  assert.deepEqual(notices, []);
});
