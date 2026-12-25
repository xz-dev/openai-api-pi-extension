# Stream compression latency record

Date: 2026-12-25

Benchmark: `/usr/bin/node scripts/benchmark-stream-compression.mjs`

Runtime: Node.js v26.15.1, Undici 8.14.1, Linux x64

## Scope

This is direct-loopback evidence only. The harness measures upload wall time,
wire ratio, and client-observed TTFT/ITL when the local server flushes at SSE
event boundaries. It does **not** model a remote gateway, proxy buffering,
loss, bandwidth throttling, or a production model's token cadence.

A remote gateway can truthfully select `Content-Encoding: gzip` or another
codec while buffering many events before flushing. Compression negotiation is
therefore a conservative default plus an observability requirement, not a
universal latency guarantee.

## Buffered upload compression

Representative JSON conversation payloads:

| payload | codec/level | compressed ratio | compression p50 |
|---|---:|---:|---:|
| 64 KiB | zstd 3 | 0.215 | 0.108 ms |
| 64 KiB | gzip 3 | 0.231 | 0.230 ms |
| 64 KiB | gzip 4 | 0.211 | 0.322 ms |
| 64 KiB | deflate 3 | 0.230 | 0.221 ms |
| 64 KiB | deflate 4 | 0.211 | 0.329 ms |
| 64 KiB | Brotli 1 | 0.238 | 0.113 ms |
| 64 KiB | Brotli 4 | 0.236 | 0.420 ms |
| 256 KiB | zstd 3 | 0.211 | 0.402 ms |
| 256 KiB | gzip 3 | 0.227 | 1.130 ms |
| 256 KiB | gzip 4 | 0.206 | 1.458 ms |
| 256 KiB | deflate 3 | 0.227 | 1.119 ms |
| 256 KiB | deflate 4 | 0.206 | 1.452 ms |
| 256 KiB | Brotli 1 | 0.233 | 0.567 ms |
| 256 KiB | Brotli 4 | 0.233 | 1.817 ms |

Policy selected from these measurements and the zlib/Brotli/Zstd level
semantics:

1. zstd level 3 remains the first upload probe.
2. gzip and deflate use level 3. Level 4 is slightly denser but crosses into
   zlib's slower level family; the byte difference is small for this workload
   while pre-send CPU directly adds to request latency, especially on slower
   client hardware.
3. Brotli uses quality 1 as the last compatibility fallback. Quality 4 cost
   about 3.2× more time at 256 KiB without improving the measured ratio.

The existing refusal/identity probe remains part of the policy. A codec is not
used merely because zlib can produce it; the endpoint must accept it, and the
compressed body must be smaller than identity.

## SSE response streaming

The local server emitted 102 small events at a nominal 5 ms cadence. Compressed
rows flush after every event. `end-only-control` intentionally withholds flush
until the end and demonstrates the batching hazard. TTFT ends at the first
text delta, not `response.created`. ITL uses the 99 gaps between 100 deltas.
Body bytes include `[DONE]` but exclude headers and transfer framing. The full
benchmark process (uploads, server and client together) used 787 ms user CPU,
160 ms system CPU and 90,248 KiB peak RSS, not per-codec memory costs.

| response encoding | flush | bytes | ratio | TTFT | mean ITL | p95 ITL | max ITL |
|---|---|---:|---:|---:|---:|---:|---:|
| identity | every event | 9124 | 1.000 | 8.26 ms | 5.11 ms | 5.50 ms | 5.79 ms |
| zstd 3 | every event | 1358 | 0.149 | 7.12 ms | 5.10 ms | 5.44 ms | 5.64 ms |
| gzip 3 | every event | 1656 | 0.181 | 6.43 ms | 5.08 ms | 5.36 ms | 5.69 ms |
| deflate 3 | every event | 1644 | 0.180 | 5.73 ms | 5.11 ms | 5.37 ms | 5.69 ms |
| Brotli 1 | every event | 9450 | 1.036 | 5.76 ms | 5.09 ms | 5.35 ms | 5.58 ms |
| gzip 3 | end-only control | 434 | 0.048 | 512.07 ms | 0.00 ms | 0.00 ms | 0.00 ms |

Interpretation:

- Correctly flushed zstd/gzip/deflate did not measurably damage TTFT or ITL on
  loopback and reduced these small-event bytes to about 15–18%.
- Brotli quality 1 expanded this small-event stream to 103.6% when forced to
  flush at every event. It remains only a low-priority compatibility fallback,
  not a preferred interactive codec.
- The end-only gzip control had the best wire ratio but delayed the first
  event until the whole 500 ms script finished. That is the failure mode this
  policy is designed to avoid.

## Advertised SSE response codecs

When Zstd response decoding is available, the request advertises:

```text
zstd;q=1.0, gzip;q=0.9, deflate;q=0.8, br;q=0.1
```

Without Zstd response decoding:

```text
gzip;q=1.0, deflate;q=0.8, br;q=0.1
```

Several codecs remain advertised because OpenAI-compatible gateways do not
support one common codec set. The q-values make the interactive latency
preference explicit instead of treating all codecs as equivalent.

## WebSocket permessage-deflate

WebSocket compression is RFC 7692 DEFLATE frame compression, not HTTP gzip,
Brotli, or Zstd content encoding. The selected client-side policy is zlib
level 3 with `clientNoContextTakeover: true` and without requesting server
no-context-takeover by default.

Rationale:

- Client request messages are independent and usually large enough to compress
  within one message. No client context takeover avoids retained cross-request
  compression state and lets `ws` skip tiny frames below its threshold.
- Server event streams have repetitive envelopes. Retaining server context can
  improve ratio; this client normally has few sockets, so the inflater state
  cost is acceptable.
- Level 3 stays in zlib's fast-level family. The exact server compression
  level is controlled by the gateway, not by this client.

## Labels and observability

Compression labels are evidence labels, not compression guarantees:

- `SSE ↑<codec>` means this client compressed the request upload.
- `SSE ↓<codec>` means the HTTP response headers declare that response
  content encoding. Because Undici transparently decompresses the body, the
  header is the available wire-level evidence.
- `WS/... ⇄DEFLATE` means the WebSocket handshake negotiated
  `permessage-deflate`; the extension is bidirectional. It does not prove that
  every frame was compressed.
- `WS/full` and `WS/continuation` describe only whether the final
  `response.create` body had a truthy `previous_response_id`. They do not
  prove server acceptance, checkpoint use, or compression.

The response codec, TTFT/ITL behavior, and proxy/gateway flush behavior still
need endpoint-specific observation when a production gateway is selected.
