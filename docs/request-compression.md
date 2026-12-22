# Request compression

The extension provides lossless request compression on stock Pi and compatible
forks. No plugin setting or fork-specific environment variable is required.
Smaller uploads preserve model input, including image data; they do not imply
fewer tokens or guaranteed latency savings.

## Compression implementation

On stock Pi, the bridge uses `@xz-dev/ai-transport`: the shared HTTP and
WebSocket policy, including encoding labels. Git and packed installs use the same
public HTTPS Git commit from `xz-dev/pi-extension-utils`. The commit includes
built JavaScript and declarations; no GitHub Packages login is needed.

If `@earendil-works/pi-ai` exports all five compatible helpers, the bridge
uses the host's entire group instead:

- `createRequestCompressionFetch`
- `getWebSocketCompressionPolicy`
- `getRequestCompressionEncoding`
- `getWebSocketCompressionEncoding`
- `transportLabel`

A partial host export set falls back to the shared package as a group. The
choice is made before sending, not by host version or in response to a failure.
The encoder and label readers always share one implementation's state.

## How it fits the transport bridge

| Requested transport | Compression path |
| --- | --- |
| `sse` | Shared HTTP encoder at the final upload |
| `websocket` / `websocket-cached` | Negotiated WebSocket `permessage-deflate` |
| `auto` | WebSocket negotiation first; an allowed HTTP fallback uses the shared HTTP encoder |

Pi's Responses adapter still serializes the request and parses the response.
The bridge receives plain JSON, parses it, and selects a transport. Only the
final HTTP sender compresses the body. Encoding before the bridge would break
its JSON parser. The final sender applies [environment proxy routing](transports.md#environment-proxies)
without changing compression or WebSocket negotiation.

The extension keeps no second downgrade cache. A refusal remembered by the
selected policy stays remembered for its endpoint/credential scope until
process exit. WebSocket compression
identity uses actual Authorization (request header over model header over API
key); an unused API key cannot reset that policy. Missing response
`Accept-Encoding` does not disable probing.

WebSocket application messages remain JSON. Gzip/zstd HTTP bodies are never sent
as WebSocket application frames.

## SSE response negotiation

On Node's built-in fetch path, the extension advertises gzip, DEFLATE and
Brotli for SSE downloads, including plain HTTP gateway URLs. It also offers
Zstd when the bundled Undici version is at least 7.11 and Node has a Zstd
decoder. Node 22's zlib can handle Zstd but its bundled fetch cannot.

The gateway chooses a response encoding and may send an uncompressed stream.
The extension preserves explicit `Accept-Encoding` headers and leaves negotiation
to custom fetch implementations and runtimes without a bundled Undici version.
This does not change the upload fallback order, WebSocket negotiation or the
meaning of the Working label.

## See the active algorithm

The default Working label appends one space and the algorithm: `SSE Zstd`,
`SSE gzip`, `SSE DEFLATE`, `SSE Brotli`, or `WS/continuation DEFLATE`.
HTTP uses the final upload encoding after any refusal fallback. WebSockets
show `DEFLATE` only after `permessage-deflate` negotiation, including pooled
connections. Uncompressed or unobservable compression adds nothing.
These labels describe the endpoint connection, not a proxy's upstream hop.

## Recovery and storage stay separate

Compression does not choose a transport, reset recovery cooldowns, authorize
extra inference retries or change remote storage. A compression refusal and a
WebSocket failure are different signals with different owners.

[Response checkpoints](response-checkpoints.md) can request `store: true` on
eligible cached transports. Their privacy, admission and no-replay rules still
apply; enabling compression does not make a failed durable request safe to
repeat over SSE.

## Checks and development

[Compression integration tests](../tests/request-compression.test.ts) cover direct
SSE, caller-supplied fetch, permitted fallback and actual compressed WebSocket
frames. The [development checks](development.md#setup-and-verification) run on
stock Pi without a preload. Loopback tests do not establish universal
gateway compatibility.

Return to [setup](../README.md) or [transport selection](transports.md), or read
[the paired Pi guide](https://github.com/xz-dev/pi/blob/main/docs/request-compression.md)
for the HTTP codec ladder and refusal rules.
