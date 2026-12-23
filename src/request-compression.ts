import * as zlib from "node:zlib";
import semver from "semver";
import * as piAI from "@earendil-works/pi-ai";
import * as shared from "@xz-dev/ai-transport";
import { observeRequestDispatch } from "@xz-dev/ai-transport/progress";

const host = piAI as typeof piAI & Partial<typeof shared>;
// Use one implementation so the sender and label reader share response state.
const compression = typeof host.createRequestCompressionFetch === "function" &&
  typeof host.getRequestCompressionEncoding === "function" &&
  typeof host.getWebSocketCompressionEncoding === "function" &&
  typeof host.getWebSocketCompressionPolicy === "function" &&
  typeof host.transportLabel === "function"
  ? host as typeof shared
  : shared;

export const {
  createRequestCompressionFetch: compressionFetch,
  getRequestCompressionEncoding,
  getWebSocketCompressionEncoding,
  getWebSocketCompressionPolicy,
  transportLabel,
} = compression;

// Node fetch advertises fewer codecs on HTTP than it decodes. Undici added
// Zstd response decoding in 7.11; Node 22's zlib alone is not sufficient.
const undici = semver.valid(process.versions.undici);
const sseEncodings = undici && semver.gte(undici, "7.11.0") && typeof zlib.createZstdDecompress === "function"
  ? "gzip, deflate, br, zstd" : "gzip, deflate, br";

export function negotiateSseResponse(request: Request): void {
  const { headers } = request;
  if (!undici || headers.has("accept-encoding") || headers.has("range") || headers.has("signature") ||
      headers.has("signature-input") || /^AWS4-/i.test(headers.get("authorization") ?? "") ||
      new URL(request.url).searchParams.has("X-Amz-Signature")) return;
  headers.set("accept-encoding", sseEncodings);
}

export function createResponsesHttpFetch(
  fetchImpl?: typeof globalThis.fetch,
  env?: Readonly<Record<string, string | undefined>>,
  fixedProxy?: string,
  proxyCa?: string,
  onDispatch?: (encoding: string | undefined) => void,
): typeof globalThis.fetch {
  const routed = shared.createEnvironmentProxyFetch(fetchImpl, env, fixedProxy, proxyCa);
  const send = observeRequestDispatch(routed, onDispatch);
  if (fetchImpl || !undici || semver.major(undici) !== 6) return compressionFetch(send);

  // Undici 6 detaches byte uploads on first send, so a 307/308 cannot replay
  // them. A Blob keeps fetch's native redirect and credential handling intact.
  return compressionFetch(async (input, init) => {
    if (init?.body instanceof Uint8Array) return send(input, { ...init, body: new Blob([init.body]) });
    if (input instanceof Request && !init?.body && input.headers.has("content-encoding")) {
      return send(new Request(input, { body: await input.blob() }), init);
    }
    return send(input, init);
  });
}
