import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

function refresh(baseUrl: string, etag?: string) {
  const persists: Array<{ models?: readonly GatewayModel[]; checkedAt?: number; etag?: string } | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const run = provider.refreshModels!({
    credential: { type: "api_key", key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } },
    stored: { models: [stored], checkedAt: 10, scope: catalogScope(baseUrl, "test-key"), ...(etag ? { etag } : {}) },
    allowNetwork: true,
    force: true,
    signal: new AbortController().signal,
    publish: async (publication: { persist?: { models: readonly GatewayModel[]; checkedAt?: number; etag?: string }; update?: () => void }) => {
      persists.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  return { provider, persists, run };
}

test("a compatible refresh sends the validator and accepts an empty 304 without parsing or compiling", async () => {
  const headers: string[] = [];
  const server = await serve((request, response) => {
    headers.push(request.headers["if-none-match"] ?? "");
    response.writeHead(304);
    response.end("{");
  });
  try {
    const result = refresh(server.baseUrl, 'W/"catalog"');
    await result.run;
    assert.deepEqual(headers, ['W/"catalog"']);
    assert.deepEqual(result.provider.getModels(), [stored]);
    const saved = result.persists.at(-1);
    assert.equal(saved?.etag, 'W/"catalog"');
    assert.ok((saved?.checkedAt ?? 0) > 10);
    assert.equal(saved?.models?.[0]?.id, "stored-model");
  } finally {
    server.close();
  }
});

test("a 304 without a usable validator is a failed refresh", async () => {
  const server = await serve((_request, response) => {
    response.writeHead(304);
    response.end("{");
  });
  try {
    const result = refresh(server.baseUrl);
    await assert.rejects(result.run, /304 without a local catalog/);
    assert.deepEqual(result.provider.getModels(), [stored]);
    assert.equal(result.persists.at(-1)?.checkedAt, undefined);
  } finally {
    server.close();
  }
});
