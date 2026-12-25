import OpenAI from "openai";

// Request-scoped Responses network recovery: one budget shared by fresh attempts
// and same-response background GET reattachments.
export const NETWORK_RECOVERY_EXTRA_ATTEMPTS = 3;
export const NETWORK_RECOVERY_JITTER_MS = 500;

const RETRY_BASE_MS = [1_000, 2_000, 4_000] as const;
const TRANSIENT_WS_CLOSE_CODES = new Set([1000, 1001, 1006, 1011, 1012, 1013, 1014]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_DESTROYED",
]);

export class ResponsesWebSocketTransportError extends Error {}

export class ResponsesWebSocketCloseError extends ResponsesWebSocketTransportError {
  code: number;
  reason: string;

  constructor(code: number, reason: string) {
    super(`Responses WebSocket closed (${code}): ${reason}`);
    this.code = code;
    this.reason = reason;
  }
}

export class ResponsesNetworkEofError extends Error {
  constructor(message = "Responses stream ended before a terminal response event") {
    super(message);
    this.name = "ResponsesNetworkEofError";
  }
}

export type NetworkRetryDelayMs = (baseMs: number, maxMs: number) => number;

export type NetworkRecoveryBudget = {
  /** Schedules one cancellable recovery wait; false means the shared budget or cancellation stopped it. */
  beforeRetry(signal?: AbortSignal): Promise<boolean>;
  /** Number of recovery waits consumed by this logical request. */
  readonly scheduled: number;
};

function abortError(): Error {
  const error = new Error("Request was aborted");
  error.name = "AbortError";
  return error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combinedSignal(primary: AbortSignal | undefined, secondary: AbortSignal | undefined): AbortSignal | undefined {
  if (!primary) return secondary;
  if (!secondary || primary === secondary) return primary;
  return AbortSignal.any([primary, secondary]);
}

/** Creates the single recovery budget for one logical provider stream call. */
export function createNetworkRecoveryBudget(
  signal: AbortSignal | undefined,
  hostDelay?: NetworkRetryDelayMs,
): NetworkRecoveryBudget {
  let scheduled = 0;
  return {
    get scheduled() {
      return scheduled;
    },
    async beforeRetry(retrySignal) {
      const control = combinedSignal(retrySignal, signal);
      if (scheduled >= NETWORK_RECOVERY_EXTRA_ATTEMPTS || control?.aborted) return false;
      const baseMs = RETRY_BASE_MS[scheduled]!;
      const maxMs = baseMs + NETWORK_RECOVERY_JITTER_MS;
      // Updated Pi returns the final delay. Official Pi has no such capability,
      // so the plugin supplies the bounded nonnegative jitter itself.
      const selected = hostDelay?.(baseMs, maxMs) ?? baseMs + Math.floor(Math.random() * (NETWORK_RECOVERY_JITTER_MS + 1));
      const delayMs = Math.min(maxMs, Math.max(0, selected));
      scheduled++;
      try {
        await sleep(delayMs, control);
      } catch {
        return false;
      }
      return !control?.aborted;
    },
  };
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
}

/** True only for transport failures; never for HTTP/application validation, auth, aborts, or explicit deadlines. */
export function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError") return false;
  // Undici wraps a denied CONNECT in a generic `fetch failed` error.
  for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
    if (/proxy authentication required|Proxy response \(\d{3}\) !== 200 when HTTP Tunneling/i.test(cause.message)) return false;
  }
  if (error instanceof ResponsesWebSocketCloseError) return TRANSIENT_WS_CLOSE_CODES.has(error.code);
  if (error instanceof ResponsesWebSocketTransportError) {
    return !/idle timeout|Unexpected server response: 4\d\d|proxy authentication required|\b407\b/i.test(error.message);
  }
  if (error instanceof ResponsesNetworkEofError) return true;
  if (error instanceof OpenAI.APIConnectionTimeoutError) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number") return false;
  const code = errorCode(error);
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return true;
  if (error instanceof OpenAI.APIError) return error instanceof OpenAI.APIConnectionError;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && cause !== error && isTransientNetworkError(cause)) return true;
  return /fetch failed|network error|connection error|connection closed|connection reset|socket hang up|socket connection was closed|terminated|unexpected end of (?:json )?input|premature close|\beof\b|ended without a stop reason/i
    .test(error.message);
}

export type BridgeNetworkFailure = {
  error: unknown;
  transport: "websocket" | "sse";
  sendStarted: boolean;
  phase: "before_response" | "stream";
  referenceRepairAttempted?: boolean;
};

/** Report EOF as evidence only. The host parser determines whether a terminal event was missing. */
export function observeSseNetworkResponse(response: Response, onFailure: (error: unknown) => void): Response {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const item = await reader.read();
        if (item.done) {
          onFailure(new ResponsesNetworkEofError());
          controller.close();
          return;
        }
        if (item.value) controller.enqueue(item.value);
      } catch (error) {
        onFailure(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Matches the SDK's explicit background replay GET, never the initial POST /responses generation. */
export function isBackgroundReplayGet(input: RequestInfo | URL, init?: RequestInit): boolean {
  const request = new Request(input, init);
  if (request.method !== "GET") return false;
  const url = new URL(request.url);
  return /\/responses\/[^/]+\/?$/.test(url.pathname)
    && url.searchParams.get("stream") === "true"
    && url.searchParams.has("starting_after");
}

const OUTPUT_EVENT_TYPES = new Set([
  "text_start",
  "text_delta",
  "text_end",
  "thinking_start",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

/** Any assistant output state, including an empty started block or a partial tool call. */
export function isOutputStateEvent(event: { type: string }): boolean {
  return OUTPUT_EVENT_TYPES.has(event.type);
}
