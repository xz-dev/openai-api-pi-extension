# Request compression

The extension provides lossless request compression on stock Pi and compatible
forks. No plugin setting or fork-specific environment variable is required.
Smaller uploads preserve model input, including image data; they do not imply
fewer tokens or guaranteed latency savings.

## Compression implementation

On stock Pi, the bridge uses `pi-extension-utils/transport`: the shared HTTP
and WebSocket policy, including encoding labels. Git and packed installs use
the same public HTTPS Git commit from `xz-dev/pi-extension-utils`. The commit
includes built JavaScript and declarations; no GitHub Packages login is needed.
`pi-extension-utils` is the package name; `pi-extension-utils/transport` and
`pi-extension-utils/transport/progress` are import subpaths. The package's
postinstall skips private runtime setup when `private-inquiry-subagents-runtime`
is absent. In a shared installation it also checks ancestor directories and
patches a verified copy of that alias; a symlink or source mismatch fails setup.

If `@earendil-works/pi-ai` exports all six compatible helpers, the bridge
uses the host's entire group instead:

- `createRequestCompressionFetch`
- `getWebSocketCompressionPolicy`
- `getRequestCompressionEncoding`
- `getWebSocketCompressionEncoding`
- `directionalTransportLabel`
- `transportLabel`

`directionalTransportLabel` is the capability marker for the current shared
transport policy. Older host helper sets can share probe state but use older
compression levels, so they are not selected. A partial or older host export
set falls back to the pinned shared package as a group. The choice is made
before sending, not by host version or in response to a failure. The encoder
and label readers always share one implementation's state.

## How it fits the transport bridge

| Requested transport | Compression path |
| --- | --- |
| `sse` | Shared HTTP encoder at the final upload |
| `websocket` / `websocket-cached` | Negotiated WebSocket `permessage-deflate` |
| `auto` | WebSocket negotiation first; an allowed HTTP fallback uses the shared HTTP encoder |

Pi's Responses adapter still serializes the request and parses the response.
The bridge receives plain JSON, parses it, and selects a transport. Only the
final HTTP sender compresses the body. Encoding before the bridge would break
its JSON parser. Upload compression uses Zstd level 3, gzip/DEFLATE level 3,
and Brotli quality 1; negotiated WebSocket `permessage-deflate` uses zlib
level 3 with client no-context-takeover. These interactive-latency choices come
from the loopback measurements in [stream compression latency](records/stream-compression-latency.md).
The final sender applies [environment proxy routing](transports.md#environment-proxies)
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
decoder. Node 22's zlib can handle Zstd but its bundled fetch cannot. The
advertisement uses explicit q-values: Zstd first when decodable, then gzip,
DEFLATE, and a low-priority Brotli compatibility fallback.

The gateway chooses a response encoding and may send an uncompressed stream.
The extension preserves explicit `Accept-Encoding` headers and leaves negotiation
to custom fetch implementations and runtimes without a bundled Undici version.
This does not change the upload fallback order, WebSocket negotiation or the
meaning of the Working label.

## See the active algorithm

The default Working label keeps compression evidence directional. `SSE ↑Zstd`
means the final HTTP request upload used Zstd after any refusal fallback;
`SSE ↓gzip` means the response carried `Content-Encoding: gzip`; both can
appear together. `WS/continuation ⇄DEFLATE` means the WebSocket handshake
negotiated bidirectional `permessage-deflate`, including pooled connections.
Uncompressed or unobservable compression adds nothing. These labels describe
the endpoint connection, not a proxy's upstream hop. Upload evidence does not
prove that the SSE response itself was compressed.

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
