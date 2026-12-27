import { _iterSSEMessages } from "openai/core/streaming";
import { isTransientNetworkError, ResponsesNetworkEofError } from "./network-recovery.ts";

const encoder = new TextEncoder();

// One request-local reader feeds the existing Pi parser, including unfinished tool arguments.
export function replayBackgroundSse(initial: Response, request: Request, send: typeof fetch,
  beforeRetry: (signal: AbortSignal) => Promise<boolean>, caller: AbortSignal | undefined,
  onLoss: (error: unknown) => void, onRejected: (status: number, attempt: number) => void,
  onRecovery?: (info: { cursor: number; attempt: number; error: unknown }) => void,
  foregroundProof?: string): Response {
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal, stop.signal, ...(caller ? [caller] : [])]);
  let id: string | undefined;
  const operationHeaders = () => {
    const headers = new Headers(request.headers);
    for (const key of ["content-type", "content-length", "content-encoding", "transfer-encoding", "idempotency-key", "x-responses-retention", "x-responses-operation"]) headers.delete(key);
    if (foregroundProof) headers.set("X-Responses-Operation", foregroundProof);
    return headers;
  };
  const cancel = () => {
    if (!foregroundProof || !id) return;
    const url = new URL(request.url);
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${id}/cancel`;
    void send(url, { method: "POST", headers: operationHeaders(), signal: AbortSignal.timeout(3000), redirect: "error" })
      .then(response => response.body?.cancel()).catch(() => {});
  };
  async function* frames() {
    let response = initial;
    let previous: string | undefined;
    let cursor = -1;
    let retained = true;
    let recoveryAttempt = 0;
    for (;;) {
      let failure: unknown = new ResponsesNetworkEofError();
      try {
        // OpenAI 7 flushes unterminated SSE records at EOF. Only delimited records can advance the cursor.
        const body = response.body!;
        const records = ReadableStream.from((async function* () {
          yield* body;
          throw new ResponsesNetworkEofError();
        })());
        for await (const frame of _iterSSEMessages(new Response(records), stop)) {
          signal.throwIfAborted();
          if (frame.data === "[DONE]") break;
          const event = JSON.parse(frame.data);
          if (event?.type === "keepalive") continue;
          if (typeof event?.type !== "string") throw new Error("Missing background response event type");
          const bytes = encoder.encode(`${frame.raw.join("\n")}\n\n`);
          if (event?.type === "error" || event?.error) {
            yield bytes;
            return;
          }
          const seq = event?.sequence_number;
          if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid background response cursor");
          const current = event.response?.id;
          if (event.response !== undefined && (typeof current !== "string" || !/^[A-Za-z0-9_-]+$/.test(current) || (id && current !== id))) {
            throw new Error("Invalid or changed background response ID");
          }
          if (event.response_id !== undefined && event.response_id !== (id ?? current)) throw new Error("Changed background response ID");
          if (seq <= cursor) {
            if (foregroundProof && (seq !== cursor || previous !== frame.data)) throw new Error("Conflicting foreground replay event");
            continue;
          }
          if (seq !== cursor + 1) throw new Error("Background response sequence gap");
          if (current) id = current;
          if (foregroundProof) previous = frame.data;
          else if (event.response?.background === false || event.response?.store === false) retained = false;
          yield bytes;
          // With no read-ahead the next pull acknowledges the previous complete frame.
          cursor = seq;
          if (["response.completed", "response.failed", "response.incomplete", "response.cancelled"].includes(event.type)
            || event.response?.status === "cancelled") return;
        }
      } catch (error) {
        if (!isTransientNetworkError(error) || error instanceof SyntaxError) throw error;
        failure = error;
      }
      signal.throwIfAborted();
      if (!id || cursor < 0 || !retained) {
        onLoss(failure);
        if (failure instanceof ResponsesNetworkEofError) return;
        throw failure;
      }
      const url = new URL(request.url);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/${id}`;
      url.searchParams.set("stream", "true");
      url.searchParams.set("starting_after", String(cursor));
      const headers = operationHeaders();
      for (;;) {
        if (!await beforeRetry(signal)) {
          signal.throwIfAborted();
          onLoss(failure);
          if (failure instanceof ResponsesNetworkEofError) return;
          throw failure;
        }
        signal.throwIfAborted();
        recoveryAttempt++;
        try { onRecovery?.({ cursor, attempt: recoveryAttempt, error: failure }); } catch { /* observation never affects replay */ }
        try {
          response = await send(url, { method: "GET", headers, signal, redirect: "error" });
        } catch (error) {
          if (!isTransientNetworkError(error)) throw error;
          failure = error;
          continue;
        }
        if (response.redirected || response.status !== 200 || !response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
          onRejected(response.status, recoveryAttempt);
          void response.body?.cancel().catch(() => {});
          throw new Error(`Background response retrieval rejected (HTTP ${response.status})`);
        }
        break;
      }
    }
  }
  async function* guardedFrames() {
    if (foregroundProof) caller?.addEventListener("abort", cancel, { once: true });
    try { yield* frames(); }
    finally { caller?.removeEventListener("abort", cancel); }
  }
  const iterator = guardedFrames();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel(reason) {
      stop.abort(reason);
      await iterator.return();
    },
  }, { highWaterMark: 0 });
  const headers = new Headers(initial.headers);
  headers.delete("content-length");
  headers.delete("x-responses-operation");
  return new Response(body, { status: initial.status, headers });
}
