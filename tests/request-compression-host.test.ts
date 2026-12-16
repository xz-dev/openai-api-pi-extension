import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as shared from "@xz-dev/ai-transport";

const capabilities = {
  compressionFetch: "createRequestCompressionFetch",
  getRequestCompressionEncoding: "getRequestCompressionEncoding",
  getWebSocketCompressionEncoding: "getWebSocketCompressionEncoding",
  getWebSocketCompressionPolicy: "getWebSocketCompressionPolicy",
  transportLabel: "transportLabel",
} as const;

for (const kind of ["absent", "partial", "complete"] as const) {
  test(`request compression selects one capability group: ${kind} host`, async () => {
    const names = Object.values(capabilities);
    const source = (kind === "absent" ? [] : kind === "partial" ? names.slice(0, -1) : names)
      .map((name) => name === "createRequestCompressionFetch"
        ? `export const ${name} = send => async (...args) => { await send(...args); throw new Error("host failed after send"); };`
        : `export const ${name} = () => {};`)
      .join("\n");
    const url = `data:text/javascript,${encodeURIComponent(source)}`;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "@earendil-works/pi-ai" ? { url, shortCircuit: true } : next(specifier, context);
      },
    });
    try {
      const selected = await import(`../src/request-compression.ts?host=${kind}`);
      const expected = kind === "complete" ? await import(url) : shared;
      for (const [local, exported] of Object.entries(capabilities)) {
        assert.equal(selected[local], expected[exported], local);
      }
      if (kind === "complete") {
        let sends = 0;
        const fetch = selected.compressionFetch(async () => { sends++; return new Response("ok"); });
        await assert.rejects(fetch("https://compression.test", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "compression ".repeat(300) }),
        }), /host failed after send/);
        assert.equal(sends, 1, "host error must not trigger a resend through the shared package");
      }
    } finally {
      hooks.deregister();
    }
  });
}
