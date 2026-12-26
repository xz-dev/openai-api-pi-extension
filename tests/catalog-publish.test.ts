import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      response.writeHead(206, { "content-type": "application/json" });
      response.end(catalog("incomplete"));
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

test("a late response from the previous scope does not replace the current catalog", { timeout: 10000 }, async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = Promise.withResolvers<void>();
  const first = await listen((_request, response) => {
    started.resolve();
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
    await started.promise;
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

test("publication rechecks local inputs after Pi queues a restore or a durable write", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-queued-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const select = (id: string) => writeFileSync(join(dir, "openai-api-extension.yaml"), `include_models: ["${id}"]\n`);
  let requests = 0;
  const server = await listen((_req, res) => {
    requests++;
    res.writeHead(200, { etag: '"tag"' }).end(catalog("a"));
  });
  t.after(server.close);
  for (const restore of [true, false]) {
    select("a");
    const provider = createOpenAIApiProvider();
    const gate = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const pending = provider.refreshModels!({
      credential: { type: "api_key", key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: server.baseUrl } },
      stored: restore ? { models: [previous], scope: catalogScope(server.baseUrl, "test-key"), checkedAt: 1, etag: '"tag"' } : undefined,
      force: true, allowNetwork: true, signal: AbortSignal.timeout(5000),
      publish: async (p: { update(): void }) => {
        queued.resolve();
        await gate.promise;
        p.update();
        return true;
      },
    } as never);
    await queued.promise;
    select("b");
    gate.resolve();
    await assert.rejects(pending, /metadata changed/);
    assert.deepEqual(provider.getModels(), []);
    assert.equal(requests, restore ? 0 : 1);
  }
});

test("local rule changes invalidate both offline rows and validators, even during compilation", { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-rules-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const select = (id: string) => writeFileSync(join(dir, "openai-api-extension.yaml"), `include_models: ["${id}"]\n`);
  const validating = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<void>();
  t.after(confirm.resolve);
  const validators: (string | undefined)[] = [];
  const server = await listen((req, res) => {
    validators.push(req.headers["if-none-match"]);
    if (req.headers["if-none-match"] && validators.length === 6) {
      validating.resolve();
      void confirm.promise.then(() => res.writeHead(304).end());
      return;
    }
    if (req.headers["if-none-match"]) return res.writeHead(304).end();
    res.writeHead(200, { etag: '"unchanged"' });
    res.end(JSON.stringify({ models: ["a", "b"].map(slug => ({ slug, context_window: 1000, max_tokens: 100 })) }));
  });
  t.after(server.close);
  const compiling = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.after(resume.resolve);
  let compiles = 0;
  const provider = createOpenAIApiProvider([], undefined, undefined, undefined, undefined, {
    loadTables: async () => {
      if (++compiles === 3) {
        compiling.resolve();
        await resume.promise;
      }
      if (compiles === 5) throw new Error("fixture compile failure");
      return { modelsDev: undefined, modelparams: undefined, degraded: [] };
    },
  });
  const saved: { models: readonly GatewayModel[]; scope: string; etag?: string }[] = [];
  const refresh = (allowNetwork = true) => provider.refreshModels!({
    credential: { type: "api_key", key: "test-key", env: { OPENAI_API_EXTENSION_BASE_URL: server.baseUrl } },
    force: true, allowNetwork, signal: AbortSignal.timeout(5000), stored: saved.at(-1),
    publish: async (p: { persist?: typeof saved[number]; update(): void }) => {
      if (p.persist) saved.push(p.persist);
      p.update();
      return true;
    },
  });
  select("a");
  await refresh();
  assert.deepEqual(provider.getModels().map(m => m.id), ["a"]);
  select("b");
  await refresh(false);
  assert.deepEqual(provider.getModels().map(m => m.id), []);
  await refresh();
  assert.deepEqual(provider.getModels().map(m => m.id), ["b"]);
  await refresh();
  assert.deepEqual(validators, [undefined, undefined, '"unchanged"']);
  assert.equal(compiles, 2);
  assert.notEqual(saved[0].scope, saved[1].scope);
  select("a");
  const late = refresh();
  await compiling.promise;
  select("b");
  await refresh();
  resume.resolve();
  await late;
  assert.equal(saved.length, 4);
  assert.deepEqual(provider.getModels().map(m => m.id), ["b"]);
  const pending = refresh();
  await validating.promise;
  select("a");
  confirm.resolve();
  await assert.rejects(pending, /metadata changed/);
  assert.equal(saved.length, 4);
  assert.deepEqual(provider.getModels(), []);
  await refresh();
  delete saved.at(-1)!.etag;
  await assert.rejects(refresh(), /fixture compile failure/);
  assert.equal(saved.length, 5);
  assert.deepEqual(provider.getModels().map(m => m.id), ["a"]);
});

test("unconditional catalog refresh keeps scoped offline rows but compiles every online 200", async (t) => {
  const original = process.env.OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH;
  process.env.OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH = "1";
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH;
    else process.env.OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH = original;
  });
  const requests: (string | undefined)[] = [];
  let denied = false;
  const server = await listen((req, res) => {
    assert.equal(req.method, "GET");
    requests.push(req.headers["if-none-match"]);
    if (denied) return res.writeHead(404).end();
    if (req.headers["if-none-match"]) return res.writeHead(304).end();
    res.writeHead(200, { etag: '"tag"' }).end(catalog("allowed"));
  });
  t.after(server.close);
  let compiles = 0;
  const provider = createOpenAIApiProvider([], undefined, undefined, undefined, undefined, {
    loadTables: async () => {
      compiles++;
      return { modelsDev: undefined, modelparams: undefined, degraded: [] };
    },
  });
  let saved: { models: readonly GatewayModel[]; checkedAt: number; scope: string; etag?: string } | undefined;
  const refresh = (allowNetwork: boolean, key = "test-key") => provider.refreshModels!({
    credential: { type: "api_key", key, env: { OPENAI_API_EXTENSION_BASE_URL: server.baseUrl } },
    force: allowNetwork, allowNetwork, signal: AbortSignal.timeout(5000), stored: saved,
    publish: async (p: { persist?: typeof saved | null; update(): void }) => {
      if (p.persist !== undefined) saved = p.persist ?? undefined;
      p.update();
      return true;
    },
  });
  await refresh(true);
  assert.equal(saved?.etag, '"tag"');
  await refresh(false, "rotated");
  assert.deepEqual(provider.getModels(), []);
  await refresh(false);
  assert.deepEqual(provider.getModels().map(m => m.id), ["allowed"]);
  assert.equal(requests.length, 1);
  await refresh(true);
  assert.deepEqual(requests, [undefined, undefined]);
  assert.equal(compiles, 2);
  denied = true;
  await assert.rejects(refresh(true), /HTTP 404/);
  assert.deepEqual(provider.getModels(), []);
  assert.equal(saved, undefined);
  await refresh(false);
  assert.deepEqual(provider.getModels(), []);
  assert.deepEqual(requests, [undefined, undefined, undefined]);
  assert.equal(compiles, 2);
});
