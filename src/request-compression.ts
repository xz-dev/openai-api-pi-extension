import * as zlib from "node:zlib";
import semver from "semver";
import * as piAI from "@earendil-works/pi-ai";
import * as shared from "pi-extension-utils/transport";
import { isTransientNetworkError } from "./network-recovery.ts";
import { observeRequestDispatch } from "pi-extension-utils/transport/progress";

const host = piAI as typeof piAI & Partial<typeof shared>;
// Use one implementation so the sender and label reader share response state.
// directionalTransportLabel is the capability marker for the current shared
// transport policy. Older host helpers use older codec levels, so falling back
// to the pinned implementation is safer than silently mixing policy generations.
const compression = typeof host.createRequestCompressionFetch === "function" &&
  typeof host.getRequestCompressionEncoding === "function" &&
  typeof host.getWebSocketCompressionEncoding === "function" &&
  typeof host.getWebSocketCompressionPolicy === "function" &&
  typeof host.directionalTransportLabel === "function" &&
  typeof host.transportLabel === "function"
  ? host as typeof shared
  : shared;

export const {
  createRequestCompressionFetch: compressionFetch,
  getRequestCompressionEncoding,
  getWebSocketCompressionEncoding,
  getWebSocketCompressionPolicy,
  directionalTransportLabel,
  transportLabel,
} = compression;

// Node fetch advertises fewer codecs on HTTP than it decodes. Undici added
// Zstd response decoding in 7.11; Node 22's zlib alone is not sufficient.
const undici = semver.valid(process.versions.undici);
// Keep several codecs for gateway compatibility, but make the interactive
// latency preference explicit: fast Zstd first, mature gzip next, then the
// deflate/Brotli compatibility fallbacks.
const sseEncodings = undici && semver.gte(undici, "7.11.0") && typeof zlib.createZstdDecompress === "function"
  ? "zstd;q=1.0, gzip;q=0.9, deflate;q=0.8, br;q=0.1" : "gzip;q=1.0, deflate;q=0.8, br;q=0.1";

export function negotiateSseResponse(request: Request): void {
  const { headers } = request;
  if (!undici || headers.has("accept-encoding") || headers.has("range") || headers.has("signature") ||
      headers.has("signature-input") || /^AWS4-/i.test(headers.get("authorization") ?? "") ||
      new URL(request.url).searchParams.has("X-Amz-Signature")) return;
  headers.set("accept-encoding", sseEncodings);
}

// Older Keeper rejects compressed JSON before parsing any request fields.
async function classifyBadRequest(response: Response): Promise<"field" | "legacy" | false> {
  if (response.status !== 400 || !response.body) return false;
  const reader = response.clone().body!.getReader();
  const bytes = new Uint8Array(4096);
  let size = 0;
  try {
    while (size < bytes.length) {
      const { value, done } = await reader.read();
      if (done) {
        const error = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)))?.error;
        if (error?.param) return "field";
        return error?.type === "invalid_request_error" && error.message === "invalid request JSON" ? "legacy" : false;
      }
      if (value.length > bytes.length - size) return "field";
      bytes.set(value, size);
      size += value.length;
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
  // The codec matcher reads only the first 4 KiB. A truncated error cannot authorize a resend.
  return "field";
}

export function createResponsesHttpFetch(
  fetchImpl?: typeof globalThis.fetch,
  env?: Readonly<Record<string, string | undefined>>,
  fixedProxy?: string,
  proxyCa?: string,
  onDispatch?: (encoding: string | undefined) => void,
  beforeRetry?: (signal?: AbortSignal) => Promise<boolean>,
): typeof globalThis.fetch {
  const routed = shared.createEnvironmentProxyFetch(fetchImpl, env, fixedProxy, proxyCa);
  const dispatch = observeRequestDispatch(routed, onDispatch);
  const send: typeof globalThis.fetch = async (input, init) => {
    if (fetchImpl || !undici || semver.major(undici) !== 6) return dispatch(input, init);
    // Undici 6 detaches byte uploads on first send. A Blob preserves native redirects.
    if (init?.body instanceof Uint8Array) return dispatch(input, { ...init, body: new Blob([init.body]) });
    if (input instanceof Request && !init?.body && input.headers.has("content-encoding")) {
      return dispatch(new Request(input, { body: await input.blob() }), init);
    }
    return dispatch(input, init);
  };
  if (!beforeRetry) return compressionFetch(send);
  return (input, init) => {
    // An unverified codec can cause an identity resend after a lost POST.
    // Only this request's transport failure consumes a recovery wait, not a 415.
    let lost: unknown;
    let rejection: Response | undefined;
    let probe = false;
    let identity = false;
    let badRequest: "field" | "legacy" | false = false;
    return compressionFetch(async (wire, opts) => {
      if (identity && rejection && badRequest !== "legacy") {
        const original = rejection;
        rejection = undefined;
        return original;
      }
      if (rejection) void rejection.body?.cancel().catch(() => {});
      rejection = undefined;
      if (lost !== undefined) {
        const signal = opts?.signal ?? (wire instanceof Request ? wire.signal : undefined);
        if (!isTransientNetworkError(lost) || !await beforeRetry(signal)) throw lost;
      }
      try {
        const response = await send(wire, opts);
        // The probe cancels the rejected body before trying identity. Preserve the API error.
        if ((probe || response.status === 400) && !response.ok && response.status !== 415) {
          badRequest = await classifyBadRequest(response);
          rejection = response;
          // Keep field text out of the codec matcher. Its fallback returns the original above.
          if (badRequest === "field") throw new Error("Responses field rejected");
          return response.clone();
        }
        return response;
      } catch (error) {
        lost = error;
        throw error;
      }
    }, (encoding) => {
      probe = encoding !== undefined;
      identity = !probe;
    })(input, init).catch((error) => {
      // A previously verified codec propagates the veto without invoking identity.
      if (badRequest !== "field" || !rejection) throw error;
      const original = rejection;
      rejection = undefined;
      return original;
    }).finally(() => { void rejection?.body?.cancel().catch(() => {}); });
  };
}
