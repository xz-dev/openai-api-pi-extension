import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { InMemoryModelsStore, type ModelsStore, type ModelsStoreEntry } from "@earendil-works/pi-ai";

// Stock pi-ai 0.84.2 and the fork ModelsStoreEntry both have models, checkedAt and etag only.
// Neither declares source or scope. File stores keep an extra enumerable field because they write JSON.
const model = { id: "m", provider: "openai-api-extension", api: "openai-responses" };

async function check(store: ModelsStore): Promise<void> {
  assert.equal(await store.read("missing"), undefined);

  const current = { models: [model], checkedAt: 100, etag: '"v1"' } as ModelsStoreEntry & { scope?: string };
  current.scope = "scope-id";
  await store.write("openai-api-extension", current);
  assert.deepEqual(await store.read("openai-api-extension"), current);

  await store.write("openai-api-extension", { models: [model] });
  const old = await store.read("openai-api-extension");
  assert.deepEqual(old?.models, [model]);
  assert.equal(old?.checkedAt, undefined);
  assert.equal(old?.etag, undefined);
  assert.equal((old as { scope?: string } | undefined)?.scope, undefined);

  await store.write("openai-api-extension", { models: null as unknown as ModelsStoreEntry["models"], checkedAt: 1 });
  const incompatible = await store.read("openai-api-extension");
  assert.equal(Array.isArray(incompatible?.models), false);
  assert.equal(incompatible?.checkedAt, 1);
}

async function withFile(make: (path: string) => ModelsStore): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-models-store-"));
  try {
    await check(make(join(dir, "models-store.json")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("stock memory store round-trips models, check time and etag, and keeps a bad old entry", async () => {
  await check(new InMemoryModelsStore());
});

test("stock file store round-trips models, check time, etag and an extra scope field", async () => {
  const file = pathToFileURL(join(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/core/models-store.js")).href;
  const { FileModelsStore } = await import(file);
  await withFile((path) => new FileModelsStore(path));
});

test("fork memory and file stores match the stock round trip", async () => {
  const root = process.env.PI_FORK_ROOT;
  if (!root) return;
  const ai = await import(pathToFileURL(join(root, "packages/ai/dist/models-store.js")).href);
  const coding = await import(pathToFileURL(join(root, "packages/coding-agent/dist/core/models-store.js")).href);
  await check(new ai.InMemoryModelsStore());
  await withFile((path) => new coding.FileModelsStore(path));
});
