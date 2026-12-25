import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { performance } from "node:perf_hooks";

// Local evidence harness for compression policy. It intentionally uses direct
// loopback only: it measures codec CPU cost, wire ratio, and client-observed
// TTFT/ITL when the server flushes at event boundaries. It does not model a
// remote gateway, proxy buffering, loss, or bandwidth throttling.

const host = "127.0.0.1";
const SSE_DONE = "data: [DONE]\n\n";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makePayload(targetBytes) {
  const words = "analyze implement function response request compression gateway streaming token latency model input output error retry checkpoint websocket transport user assistant system code review file path test failure success".split(" ");
  let seed = 42;
  const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const items = [];
  let bytes = 0;
  let index = 0;
  while (bytes < targetBytes) {
    const text = Array.from({ length: 12 }, () =>
      Array.from({ length: 18 }, () => words[Math.floor(rand() * words.length)]).join(" ") + " " + Math.floor(rand() * 1e9).toString(36)
    ).join(". ");
    const item = { type: "message", role: index % 2 ? "assistant" : "user", id: `msg_${index}`, content: [{ type: "text", text }] };
    bytes += JSON.stringify(item).length;
    items.push(item);
    index++;
  }
  return Buffer.from(JSON.stringify({ model: "bench-gpt", stream: true, input: items }));
}

function makeEvents(count = 100) {
  const events = [{ type: "response.created", response: { id: "resp_bench", status: "in_progress" } }];
  const words = "compression streaming latency token response reasoning json websocket gateway benchmark event boundary".split(" ");
  for (let i = 0; i < count; i++) {
    events.push({ type: "response.output_text.delta", delta: Array.from({ length: 4 }, (_, j) => words[(i + j * 3) % words.length]).join(" ") });
  }
  events.push({ type: "response.completed", response: { id: "resp_bench", status: "completed" } });
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function zstdOptions(level) {
  return { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } };
}

function brotliOptions(quality) {
  return { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } };
}

function benchSync(fn, iterations = 30) {
  fn();
  const times = [];
  let output;
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    output = fn();
    times.push(performance.now() - start);
  }
  return { output, p50Ms: median(times) };
}

function uploadRows() {
  const rows = [];
  for (const [size, input] of [["64KiB", makePayload(64_000)], ["256KiB", makePayload(256_000)]]) {
    const candidates = [
      ["zstd3", () => zlib.zstdCompressSync(input, zstdOptions(3))],
      ["gzip3", () => zlib.gzipSync(input, { level: 3 })],
      ["gzip4", () => zlib.gzipSync(input, { level: 4 })],
      ["deflate3", () => zlib.deflateSync(input, { level: 3 })],
      ["deflate4", () => zlib.deflateSync(input, { level: 4 })],
      ["br1", () => zlib.brotliCompressSync(input, brotliOptions(1))],
      ["br4", () => zlib.brotliCompressSync(input, brotliOptions(4))],
    ];
    for (const [codec, compress] of candidates) {
      const result = benchSync(compress, size === "256KiB" ? 12 : 40);
      rows.push({ size, codec, inputBytes: input.length, compressedBytes: result.output.length, ratio: result.output.length / input.length, p50Ms: result.p50Ms });
    }
  }
  return rows;
}

function compressor(codec) {
  if (codec === "gzip") return { stream: zlib.createGzip({ level: 3 }), flush: zlib.constants.Z_SYNC_FLUSH };
  if (codec === "deflate") return { stream: zlib.createDeflate({ level: 3 }), flush: zlib.constants.Z_SYNC_FLUSH };
  if (codec === "br") return { stream: zlib.createBrotliCompress(brotliOptions(1)), flush: zlib.constants.BROTLI_OPERATION_FLUSH };
  if (codec === "zstd") return { stream: zlib.createZstdCompress(zstdOptions(3)), flush: zlib.constants.ZSTD_e_flush };
  return null;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  return server.address().port;
}

async function runSse(codec, lines, flushEvery = 1, cadenceMs = 5) {
  let wireBytes = 0;
  const server = http.createServer(async (req, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "close",
      ...(codec === "identity" ? {} : { "content-encoding": codec }),
    });
    const zip = compressor(codec);
    if (!zip) {
      for (let i = 0; i < lines.length; i++) {
        wireBytes += Buffer.byteLength(lines[i]);
        res.write(lines[i]);
        if (cadenceMs && i < lines.length - 1) await sleep(cadenceMs);
      }
      wireBytes += Buffer.byteLength(SSE_DONE);
      res.end(SSE_DONE);
      return;
    }
    zip.stream.on("data", (chunk) => { wireBytes += chunk.length; });
    zip.stream.pipe(res);
    for (let i = 0; i < lines.length; i++) {
      zip.stream.write(lines[i]);
      if ((i + 1) % flushEvery === 0) zip.stream.flush(zip.flush);
      if (cadenceMs && i < lines.length - 1) await sleep(cadenceMs);
    }
    zip.stream.end(SSE_DONE);
  });
  const port = await listen(server);
  try {
    const started = performance.now();
    const response = await fetch(`http://${host}:${port}/sse`);
    assert.equal(response.status, 200);
    const arrivals = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      const now = performance.now();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (block.startsWith("data: ") && block !== "data: [DONE]" &&
            JSON.parse(block.slice(6)).type === "response.output_text.delta") arrivals.push(now - started);
      }
    }
    assert.equal(arrivals.length, lines.length - 2); // Exclude created and completed.
    const gaps = arrivals.slice(1).map((time, index) => time - arrivals[index]).sort((a, b) => a - b);
    return { codec, wireBytes, ttftMs: arrivals[0], itlMeanMs: gaps.reduce((a, b) => a + b, 0) / gaps.length, itlP95Ms: gaps[Math.floor(gaps.length * 0.95)], maxItlMs: gaps.at(-1) };
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function undiciAtLeast(version) {
  const [wantMajor, wantMinor] = version.split(".").map(Number);
  const [major = 0, minor = 0] = (process.versions.undici ?? "0.0").split(".").map(Number);
  return major > wantMajor || (major === wantMajor && minor >= wantMinor);
}

async function sseRows() {
  const lines = makeEvents();
  const rawBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0) + Buffer.byteLength(SSE_DONE);
  const codecs = ["identity", "gzip", "deflate", "br"];
  if (typeof zlib.createZstdCompress === "function" && undiciAtLeast("7.11")) codecs.splice(1, 0, "zstd");
  const rows = [];
  for (const codec of codecs) {
    const repeats = [];
    for (let i = 0; i < 3; i++) repeats.push(await runSse(codec, lines));
    if (codec === "identity") assert.ok(repeats.every((row) => row.wireBytes === rawBytes));
    rows.push({
      codec,
      flush: "every-event",
      wireBytes: median(repeats.map((row) => row.wireBytes)),
      ratio: median(repeats.map((row) => row.wireBytes)) / rawBytes,
      ttftMs: median(repeats.map((row) => row.ttftMs)),
      itlMeanMs: median(repeats.map((row) => row.itlMeanMs)),
      itlP95Ms: median(repeats.map((row) => row.itlP95Ms)),
      maxItlMs: median(repeats.map((row) => row.maxItlMs)),
    });
  }
  const noFlush = await runSse("gzip", lines, lines.length + 1);
  rows.push({ codec: "gzip", flush: "end-only-control", wireBytes: noFlush.wireBytes, ratio: noFlush.wireBytes / rawBytes, ttftMs: noFlush.ttftMs, itlMeanMs: noFlush.itlMeanMs, itlP95Ms: noFlush.itlP95Ms, maxItlMs: noFlush.maxItlMs });
  return { rawBytes, rows };
}

const result = {
  runtime: { node: process.version, undici: process.versions.undici, platform: process.platform, arch: process.arch },
  scope: "direct loopback; no bandwidth/loss/proxy model; compressed SSE rows use per-event flush unless marked end-only-control",
  upload: uploadRows(),
  sse: await sseRows(),
  processUsage: process.resourceUsage(),
};
console.log(JSON.stringify(result, null, 2));
