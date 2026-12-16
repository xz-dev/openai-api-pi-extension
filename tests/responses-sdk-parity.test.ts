import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import { WebSocketServer } from "ws";
import { createOpenAIApiProvider } from "../index.ts";
import { closeResponsesWebSockets } from "../src/responses-websocket-fetch.ts";
import { readJsonBody } from "./fixtures/wire-decode.ts";

function providerEvents(toolUse: boolean) {
  const message = { type: "message", id: "msg_parity", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "hello", annotations: [] }] };
  const call = { type: "function_call", id: "fc_parity", call_id: "call_parity", name: "lookup",
    arguments: '{"query":"example"}', status: "completed" };
  return [
    { type: "response.created", response: { id: "resp_parity" } },
    { type: "response.output_item.added", output_index: 0, item: message },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "hello" },
    { type: "response.output_item.done", output_index: 0, item: message },
    ...(toolUse ? [
      { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: call.arguments },
      { type: "response.output_item.done", output_index: 1, item: call },
    ] : []),
    { type: toolUse ? "response.completed" : "response.incomplete", response: {
      id: "resp_parity", status: toolUse ? "completed" : "incomplete",
      ...(toolUse ? {} : { incomplete_details: { reason: "max_output_tokens" } }),
      output: toolUse ? [message, call] : [message],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    } },
  ];
}

for (const method of ["stream", "streamSimple"] as const) {
  for (const stopReason of ["toolUse", "length"] as const) {
    test(`Responses SDK parity: ${method} preserves wire fields and ${stopReason} events`, async (t) => {
      const toolUse = stopReason === "toolUse";
      const events = providerEvents(toolUse).map((event) => JSON.stringify(event));
      const uploads: Array<{ transport: "sse" | "websocket"; body: Record<string, unknown> }> = [];
      const http = createServer(async (request, response) => {
        uploads.push({ transport: "sse", body: await readJsonBody(request) as Record<string, unknown> });
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(events.map((event) => `data: ${event}\n\n`).join("") + "data: [DONE]\n\n");
      });
      const wss = new WebSocketServer({ server: http });
      wss.on("connection", (socket) => socket.on("message", (raw) => {
        uploads.push({ transport: "websocket", body: JSON.parse(String(raw)) });
        for (const event of events) socket.send(event);
      }));
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      t.after(async () => {
        closeResponsesWebSockets();
        for (const client of wss.clients) client.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        await new Promise<void>((resolve) => http.close(() => resolve()));
      });
      const address = http.address();
      assert.ok(address && typeof address === "object");
      const model = { id: "mock-parity", name: "Mock", provider: "openai-api-extension", api: "openai-responses" as const,
        baseUrl: `http://127.0.0.1:${address.port}/v1`, reasoning: true, input: ["text"] as ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 };
      const context = { systemPrompt: "Help with lookups.", messages: [{ role: "user" as const, content: "lookup ".repeat(250), timestamp: 1 }],
        tools: [{ name: "lookup", description: "Look something up", parameters: { type: "object", properties: { query: { type: "string" } } } }] };
      const extensionField = { nested: ["keep", { value: 7 }] };
      const options = { apiKey: "sdk-parity-key", maxRetries: 0, maxTokens: 512,
        reasoning: "medium" as const, reasoningEffort: "medium" as const, serviceTier: "priority" as const,
        onPayload: (payload: unknown) => ({ ...(payload as Record<string, unknown>), future_sdk_field: extensionField }) };
      const native = { stream, streamSimple };
      const plugin = createOpenAIApiProvider();
      const collect = async (api: typeof native | typeof plugin, transport: "sse" | "websocket") => {
        const output = api[method](model, context, { ...options, transport });
        const events: Array<{ type: string }> = [];
        for await (const event of output) {
          // Partial messages are mutable; compare event payloads and the final result instead.
          const { partial, message, error, ...value } = event as typeof event & { partial?: unknown; message?: unknown; error?: unknown };
          events.push(structuredClone(value));
        }
        // Ignore timing data and the bridge's replay-policy annotation.
        const { timestamp, durationMs, responseAncestry, ...result } = await output.result() as Awaited<ReturnType<typeof output.result>> & {
          durationMs?: number; responseAncestry?: string;
        };
        assert.equal(result.stopReason, stopReason, result.errorMessage);
        return { events, result };
      };

      const expected = await collect(native, "sse");
      const actualSse = await collect(plugin, "sse");
      const actualWs = await collect(plugin, "websocket");
      assert.deepEqual(uploads.map(({ transport }) => transport), ["sse", "sse", "websocket"]);
      const [nativeUpload, pluginSse, pluginWs] = uploads;
      if (method === "stream") assert.equal(nativeUpload.body.service_tier, "priority");
      assert.deepEqual(nativeUpload.body.future_sdk_field, extensionField);
      const { type, ...wsPayload } = pluginWs.body;
      assert.equal(type, "response.create"); // Only the WS envelope is transport-specific.
      assert.deepEqual(pluginSse.body, nativeUpload.body, "SSE request differs from the same SDK's native request");
      assert.deepEqual(wsPayload, nativeUpload.body, "WS request differs from the same SDK's native request");
      assert.ok(expected.events.some(({ type }) => type === "text_delta"));
      if (toolUse) for (const event of ["toolcall_start", "toolcall_delta", "toolcall_end"]) {
        assert.ok(expected.events.some(({ type }) => type === event), `native stream did not emit ${event}`);
      }
      assert.deepEqual(actualSse, expected);
      assert.deepEqual(actualWs, expected);
    });
  }
}
