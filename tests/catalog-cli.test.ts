import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = process.env.PI_CATALOG_CLI;
test("Pi restores an environment-only snapshot across processes without probing or crossing credentials", { skip: !cli }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "catalog-cli-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "openai-api-extension.yaml"), 'chain: ["@self"]\n');
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.headers["if-none-match"] === '"fixture"') return res.writeHead(304, { ETag: '"fixture"' }).end();
    res.writeHead(200, { "Content-Type": "application/json", ETag: '"fixture"' });
    res.end(JSON.stringify({ models: [{ slug: "loopback-row", context_window: 64000, max_tokens: 8192 }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const list = async (key: string, ...flags: string[]) => {
    const { stdout, stderr } = await promisify(execFile)(cli!, ["--no-extensions", "-e", resolve(import.meta.dirname, "../index.ts"), ...flags, "--list-models"], {
      cwd: home, timeout: 20000, env: {
        HOME: home, PI_CODING_AGENT_DIR: home, PATH: process.env.PATH, NO_PROXY: "127.0.0.1",
        OPENAI_API_EXTENSION_BASE_URL: `http://127.0.0.1:${addr.port}/v1`, OPENAI_API_EXTENSION_API_KEY: key,
        npm_config_offline: "true", PI_SKIP_VERSION_CHECK: "1",
      },
    });
    return { visible: /^openai-api-extension\s+loopback-row\b/m.test(stdout), stderr };
  };
  assert.ok((await list("fixture-a", "--refresh")).visible, "cold refresh");
  assert.equal(requests, 1);
  const path = join(home, "models-store.json");
  const store = JSON.parse(await readFile(path, "utf8"));
  const entry = store["openai-api-extension"];
  assert.ok(entry.scope);
  delete entry.scope;
  await writeFile(path, JSON.stringify(store));
  const legacy = await list("fixture-a");
  assert.equal(legacy.visible, false);
  assert.match(legacy.stderr, /openai-api-extension.*pi --refresh --list-models/);
  assert.equal(requests, 1, "upgrade must not probe during offline restore");
  assert.ok((await list("fixture-a", "--refresh")).visible, "replace unbound cache without its validator");
  const warm = await list("fixture-a");
  assert.ok(warm.visible, "warm offline list");
  assert.doesNotMatch(warm.stderr, /pi --refresh --list-models/);
  assert.equal((await list("fixture-b")).visible, false, "different key");
  assert.equal(requests, 2, "ordinary listing must not use the network");
});
