import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { catalogClientVersion, createOpenAIApiProvider, catalogScope, type GatewayModel } from "../index.ts";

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

async function listen(status: number, body?: string) {
  const headers: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    headers.push(request.headers["if-none-match"]);
    response.writeHead(status, { "content-type": "application/json", etag: '"fresh"' });
    response.end(body === undefined ? JSON.stringify({ models: [{ slug: "fresh-model", context_window: 1000, max_tokens: 100 }] }) : body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { headers, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => server.close() };
}

function call(baseUrl: string, key: string | undefined, scope: string | undefined, signal = new AbortController().signal) {
  const persists: Array<{ scope?: string; etag?: string; models?: readonly { id: string }[] } | null | undefined> = [];
  const provider = createOpenAIApiProvider([]);
  const task = provider.refreshModels!({
    credential: key ? { type: "api_key", key, env: { OPENAI_API_EXTENSION_BASE_URL: baseUrl } } : undefined,
    stored: { models: [stored], checkedAt: 10, etag: '"old"', ...(scope ? { scope } : {}) },
    allowNetwork: key !== undefined,
    force: true,
    signal,
    publish: async (publication: { persist?: { scope?: string; etag?: string; models?: readonly { id: string }[] } | null; update?: () => void }) => {
      persists.push(publication.persist);
      publication.update?.();
      return true;
    },
  });
  return { provider, persists, task };
}

test("scope changes when the endpoint, account or client version changes", () => {
  assert.equal(catalogScope("https://gateway.example/v1", "account-a", "1"), catalogScope("https://gateway.example/v1", "account-a", "1"));
  assert.notEqual(catalogScope("https://gateway.example/v1", "account-a", "1"), catalogScope("https://other.example/v1", "account-a", "1"));
  assert.notEqual(catalogScope("https://gateway.example/v1", "account-a", "1"), catalogScope("https://gateway.example/v1", "account-b", "1"));
  assert.notEqual(catalogScope("https://gateway.example/v1", "account-a", "1"), catalogScope("https://gateway.example/v1", "account-a", "2"));
  assert.equal(catalogScope("https://gateway.example/v1", "account-a", "1").includes("account-a"), false);
});

test("only xz build revisions of the same Pi release share the catalog URL and scope", () => {
  const scope = (version: string) => catalogScope("https://gateway.example/v1", "account-a", version);
  for (const build of ["1.12.0-xz.560.1.g23af2908", "1.12.0-xz.561.1.g4ac137c9"]) {
    assert.equal(catalogClientVersion(build), "1.12.0");
    assert.equal(scope(build), scope("1.12.0"));
  }
  assert.notEqual(scope("1.12.1-xz.561.1.g4ac137c9"), scope("1.12.0"));
  for (const version of ["1.12.0-rc.1", "1.12.0-xz.561", "1.12.0-xz.561.1.g4ac137c9-dirty", "1.12.0+build"]) {
    assert.equal(catalogClientVersion(version), version);
    assert.notEqual(scope(version), scope("1.12.0"));
  }
});

test("logout and a mismatched scope do not restore the snapshot or send its validator", async () => {
  const server = await listen(200);
  try {
    const loggedOut = call(server.baseUrl, undefined, catalogScope(server.baseUrl, "test-key", "1"), new AbortController().signal);
    await loggedOut.task;
    assert.deepEqual(loggedOut.provider.getModels(), []);
    const mismatched = call(server.baseUrl, "test-key", catalogScope(server.baseUrl, "test-key", "stale-client"));
    await mismatched.task;
    assert.equal(server.headers[0], undefined);
    assert.equal(mismatched.provider.getModels()[0]?.id, "fresh-model");
  } finally {
    server.close();
  }
});

test("an unbound legacy entry is neither a fallback nor a source of validators", async (t) => {
  const server = await listen(503, "");
  t.after(server.close);
  const offline = call(server.baseUrl, undefined, undefined);
  await offline.task;
  assert.deepEqual(offline.provider.getModels(), []);
  const online = call(server.baseUrl, "test-key", undefined);
  await assert.rejects(online.task, /HTTP 503/);
  assert.deepEqual(online.provider.getModels(), []);
  assert.deepEqual(server.headers, [undefined]);
});

test("rotating credentials or changing the route fails closed on a cold network error", async (t) => {
  const server = await listen(503, "");
  t.after(server.close);
  const scope = catalogScope(server.baseUrl, "old-key");
  for (const [endpoint, key] of [[server.baseUrl, "other-key"], [`${server.baseUrl}/other`, "old-key"]]) {
    const next = call(endpoint, key, scope);
    await assert.rejects(next.task, /HTTP 503/);
    assert.deepEqual(next.provider.getModels(), []);
    assert.deepEqual(next.persists, []);
  }
  assert.deepEqual(server.headers, [undefined, undefined]);
});

test("only the HTTP status can cause a denial, not error text reflecting another status", async (t) => {
  const forbidden = await listen(403, "");
  const transient = await listen(500, "previous HTTP 401");
  t.after(forbidden.close);
  t.after(transient.close);
  const reject = call(forbidden.baseUrl, "test-key", catalogScope(forbidden.baseUrl, "test-key"));
  await assert.rejects(reject.task, /HTTP 403/);
  assert.deepEqual(reject.provider.getModels(), []);
  assert.equal(reject.persists.at(-1), null);
  const keep = call(transient.baseUrl, "test-key", catalogScope(transient.baseUrl, "test-key"));
  await assert.rejects(keep.task, /HTTP 500/);
  assert.deepEqual(keep.provider.getModels(), [stored]);
  assert.equal(keep.persists.includes(null), false);
});

test("denial clears the snapshot and keeps the opaque HTTP 404 mapping", async () => {
  const denied = await listen(401, "token test-key");
  const opaque = await listen(404, "");
  try {
    const rejected = call(denied.baseUrl, "test-key", catalogScope(denied.baseUrl, "test-key"));
    await assert.rejects(rejected.task, (error: Error) => {
      assert.equal(error.message, "Model discovery failed: HTTP 401: token [REDACTED]");
      assert.equal(error.message.includes("test-key"), false);
      return true;
    });
    assert.deepEqual(rejected.provider.getModels(), []);
    assert.equal(rejected.persists.at(-1), null);

    const hidden = call(opaque.baseUrl, "test-key", catalogScope(opaque.baseUrl, "test-key"));
    await assert.rejects(hidden.task, (error: Error) => {
      assert.equal(error.message, "Model discovery failed: HTTP 404");
      return true;
    });
    assert.deepEqual(hidden.provider.getModels(), []);
    assert.equal(hidden.persists.at(-1), null);
  } finally {
    denied.close();
    opaque.close();
  }
});
