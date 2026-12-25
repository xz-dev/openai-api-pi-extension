import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import type { Model } from "@earendil-works/pi-ai";
import * as shared from "pi-extension-utils/transport";

const capabilities = {
  compressionFetch: "createRequestCompressionFetch",
  getRequestCompressionEncoding: "getRequestCompressionEncoding",
  getWebSocketCompressionEncoding: "getWebSocketCompressionEncoding",
  getWebSocketCompressionPolicy: "getWebSocketCompressionPolicy",
  directionalTransportLabel: "directionalTransportLabel",
  transportLabel: "transportLabel",
} as const;

for (const kind of ["absent", "partial", "legacy", "complete"] as const) {
  test(`request compression selects one capability group: ${kind} host`, async () => {
    const names = Object.values(capabilities);
    const source = (kind === "absent" ? [] : kind === "partial" ? names.filter((name) => name !== "transportLabel")
      : kind === "legacy" ? names.filter((name) => name !== "directionalTransportLabel") : names)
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

test("Responses SSE bridge uses the complete host encoder and its response label state", async () => {
  const source = `
    export * from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
    export { getWebSocketCompressionEncoding, getWebSocketCompressionPolicy }
      from ${JSON.stringify(import.meta.resolve("pi-extension-utils/transport"))};
    import { gzipSync } from "node:zlib";
    const encodings = new WeakMap();
    export const createRequestCompressionFetch = send => async (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set("content-encoding", "gzip");
      const response = await send(new Request(request, { headers, body: gzipSync(await request.text()) }));
      encodings.set(response, "gzip");
      return response;
    };
    export const getRequestCompressionEncoding = response => encodings.get(response);
    export const transportLabel = (transport, encoding) => encoding ? transport + " host/" + encoding : transport;
    export const directionalTransportLabel = (transport, encodings) => encodings.upload ? transport + " ↑host/" + encodings.upload : transport;
  `;
  const url = `data:text/javascript,${encodeURIComponent(source)}`;
  const src = new URL("../src/", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "@earendil-works/pi-ai" && context.parentURL?.startsWith(src)
        ? { url, shortCircuit: true }
        : next(specifier, context);
    },
  });
  try {
    const { createResponsesWebSocketBridge } = await import("../src/responses-websocket-fetch.ts");
    const host = await import(url);
    const baseUrl = "https://host-compression.test/v1";
    const model = {
      id: "mock-gpt", name: "Mock GPT", provider: "openai-api-extension", api: "openai-responses", baseUrl,
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 16384,
    } satisfies Model<"openai-responses">;
    const uploads: Request[] = [];
    const labels: Array<string | undefined> = [];
    const reply = new Response("ok");
    const phases: string[] = [];
    const bridge = createResponsesWebSocketBridge(model, {
      transport: "sse",
      onRequestPhase: (phase, label) => { phases.push(`${label ?? "-"}: ${phase}`); },
      env: { NO_PROXY: "*" },
      fetch: async (input, init) => { uploads.push(new Request(input, init)); return reply; },
      onTransport: (label) => { labels.push(label); },
    });
    const payload = { model: model.id, input: "compress this ".repeat(300) };
    const response = await bridge.fetch(`${baseUrl}/responses`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    assert.notEqual(response, reply, "network observation copies the SSE response stream");
    assert.equal(host.getRequestCompressionEncoding(reply), "gzip");
    assert.equal(host.getRequestCompressionEncoding(response), undefined, "the copied observer response is outside the host encoder's identity map");
    assert.equal(shared.getRequestCompressionEncoding(response), undefined);
    assert.deepEqual(labels, ["SSE ↑host/gzip"]);
    assert.deepEqual(phases, ["-: request", "SSE ↑host/gzip: waiting", "SSE ↑host/gzip: waiting output"]);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].headers.get("content-encoding"), "gzip");
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(await uploads[0].arrayBuffer())).toString()), payload);
  } finally {
    hooks.deregister();
  }
});
