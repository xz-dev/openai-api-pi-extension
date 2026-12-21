import * as piAI from "@earendil-works/pi-ai";
import * as shared from "@xz-dev/ai-transport";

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

export function createResponsesHttpFetch(
  fetchImpl?: typeof globalThis.fetch,
  env?: Readonly<Record<string, string | undefined>>,
  fixedProxy?: string,
  proxyCa?: string,
): typeof globalThis.fetch {
  // Route inside the selected encoder so every send keeps its dispatcher and response encoding state.
  return compressionFetch(shared.createEnvironmentProxyFetch(fetchImpl, env, fixedProxy, proxyCa));
}
