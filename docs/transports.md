# Transports

Pi's `transport` setting selects behavior. Absent transport defaults to `auto`
for both `stream` and `streamSimple`, including checkpoint policy/capture:

- `sse`: normal HTTP `POST /v1/responses` stream.
- `websocket`: a fresh Responses WebSocket per request.
- `websocket-cached`: reuses a session WebSocket and sends
  `previous_response_id` plus only new input when the conversation prefix still
  matches; otherwise sends full local context or fails if known server ancestry
  cannot be preserved.
- `auto`: tries cached WebSocket first. Transport failures count toward the
  existing session-scoped WebSocket budget. The fourth failure selects SSE for
  two minutes. Failed recovery probes step to three, four and at most five
  minutes. Recovery uses a fresh WebSocket and full local context, preserving
  an explicit caller parent. Once SSE is selected, that attempt stays on SSE.
  A completed WebSocket success resets progression; only the recovery owner
  clears its active deadline. One recovery request runs at a time per
  endpoint/session/header identity; concurrent requests use SSE until it finishes.
  Cancellation does not count as a failure. A new turn can use a confirmed
  stored anchor when its identity and history still match.
  Ordinary API, protocol and local errors do not consume the transport budget or select SSE.

## Transient network recovery

This extension owns transient Responses network recovery for both `stream` and
`streamSimple`, independent of Pi's ordinary provider retry count. It applies
under explicit `sse`, `websocket`, `websocket-cached` and `auto`.

A local SDK deadline before the first WS event does not start a network retry,
even if the peer immediately acknowledges the client close with code 1000.
The outcome remains unknown. A separate host retry can still start another turn.
If a later handshake fails after an earlier WS create may have reached the
server, the final error preserves that warning. The number of transport attempts
does not indicate how many requests ran or incurred charges.

Before any assistant output state exists, a transient network loss may start a
fresh `response.create`, even when the prior send was ambiguous and might have
reached the server. That duplicate execution and billing risk is deliberate,
but bounded: the initial attempt may be followed by at most three recovery
attempts. The waits use 1, 2 and 4 second bases plus bounded 0-500 ms jitter.
When the host Responses API exposes `networkRetryDelayMs`, the plugin calls it
exactly once for each wait and uses its clamped result as the whole delay;
otherwise the plugin generates the bounded jitter itself. `response.created`
alone is not output state.

Once any text, reasoning or tool-call state exists, a fresh generation is never
replayed. Explicit SSE can continue only by reattaching to the same response
with `GET /responses/{id}?stream=true&starting_after=...`. A host advertising
background replay keeps its native parser and retrieval loop. On stock Pi the
plugin instead feeds complete SSE events into one host stream and resumes at
the last accepted sequence number. Both paths share the same three recovery
waits with the initial request. The stock path requires explicit `sse`,
`background:true`, `stream:true`, compatible storage and a stable response ID.
It never enables storage or background execution, never follows retrieval
redirects, and never shares a live cursor across calls. Duplicate sequences
are ignored; gaps, changed IDs and rejected retrievals stop that stream.
A foreground `request_timeout` error event is not an invitation to reconnect.
If same-response
reattachment is unavailable or exhausted, the partial output is terminal. WS
responses have no such HTTP reattachment path here, so output-state loss is
terminal without another create. Aborting the caller's signal stops the current
wait and does not regenerate. Authentication failures and explicit API/protocol
failures, including HTTP status responses and application error frames, neither
regenerate nor consume this network recovery budget.

Durable reference repair remains stricter: after a consumed reference repair,
the logical request is terminal rather than regenerated.

Before any response starts, a coded `websocket_connection_limit_reached` rejection
allows one fresh-WebSocket retry, independent of `maxRetries`. Checkpoint-active
requests still require full local history and no consumed reference repair; with
checkpoints disabled, caller-owned parents pass through unchanged. Repeated limits
enter the transport failure budget: auto with a session selects SSE on the fourth
failure, while sessionless auto can select SSE immediately after its fresh retry.

Explicit `websocket` and `websocket-cached` modes fail without SSE fallback.
Recovery belongs to this extension's Responses bridge, not Pi's built-in Codex
transport. It requires no fork-only WebSocket state accessors or extra
configuration. [Request compression](request-compression.md) works on both stock
Pi and compatible forks.

The bridge uses Pi's existing request builder and response parser through its
public `fetch` injection point; it does not copy Pi's Responses protocol code.
[Provider entry](../index.ts) explicitly selects SSE **inside the SDK**, so newer
hosts cannot bypass the [bridge](../src/responses-websocket-fetch.ts) with a second
native WebSocket planner. The bridge keeps the caller's requested transport.
Explicit `sse` uses HTTP without attempting WebSocket and hard-disables
checkpoints.
Where the host exposes `onTransport(transport, model)`, bridge requests report
`WS/full`, `WS/continuation`, or actual fallback `SSE`, never the internal SSE
parser mode. Continuation labels describe the sent parent reference, not a
server cache hit. Observer failures do not retry inference.
Only same-response recovery uses a `/recovery` label. An explicit background
retrieval is always `SSE/recovery`, even when the lost operation originated on
WS: the retrieval wire transport is an HTTP GET, not a WS attach. A fresh
`response.create` after a network loss, an ordinary full upload, a continuation,
and ordinary WS-to-SSE fallback are new generation attempts and are **not**
labeled recovery. `WS/recovery` is reserved for a future real same-response WS
resume path; no such path is wired in this plugin.

## Request progress

In interactive stock Pi the extension uses its own footer status, without
replacing other extensions' Working messages. When Pi supplies the optional
`onRequestPhase` observer, Pi owns the display instead. Only one is active.

- `request`: preparing the request, including local payload processing.
- `connecting`: opening a new WebSocket. A reused socket skips this stage.
- `waiting`: the open socket accepted the send or the HTTP sender received the
  upload. This does not prove that the gateway received the whole request.
- `waiting output`: the first WS response event or successful HTTP headers
  arrived. `response.created` alone is not model output.
- `response`: a text or reasoning delta or a tool call has started.

The label follows the actual attempt, including reconnects and SSE fallback.
A new attempt can return to an earlier stage. Completion, cancellation and
session shutdown clear the extension's status. Progress does not change the
retry policy, storage, or the separate `onTransport` notification.

## Fixed proxy

When the top-level [`proxy` key](configuration.md#plugin-proxy) is set, every
gateway request from this extension uses that proxy: `/login` validation,
catalog refresh, `/provider-info`, the catalog fetch for `/provider-metadata`,
and Responses HTTP/SSE and WS/WSS from both `stream` and `streamSimple`.
Redirects, retries, reconnects, and permitted WebSocket-to-SSE fallback all
keep the same proxy. If the configuration is invalid or the proxy fails, the
extension reports an error rather than switching to another proxy or connecting
directly.

The fixed proxy ignores all process and provider-scoped proxy and bypass
settings, including `NO_PROXY=*`, lowercase spellings, npm aliases, and
protocol-specific settings. It does not change process variables or global
network settings, or affect other providers, extensions, or the metadata
package manager.

## Environment proxies

Without a fixed proxy, the extension honors the following environment settings
for Responses HTTP/SSE and WebSocket on Windows, macOS and Linux. Set variables
before starting Pi, or pass a provider-scoped `env` when calling the provider
programmatically. Scoped aliases are tried before process aliases of the same
priority group; lowercase wins when both spellings of an alias are set. Empty
values fall back to other aliases.

| Destination | Settings in order (also lowercase) |
| --- | --- |
| `http:` | `NPM_CONFIG_HTTP_PROXY`, `HTTP_PROXY` |
| `https:` | `NPM_CONFIG_HTTPS_PROXY`, `HTTPS_PROXY`, then HTTP settings |
| `ws:` | `WS_PROXY`, then HTTP settings |
| `wss:` | `WSS_PROXY`, then HTTPS settings, then HTTP settings |
| Any of the above, if no earlier setting applies | `NPM_CONFIG_PROXY`, `ALL_PROXY` |

An HTTP setting used for HTTPS or WSS retains its scheme. A scheme-less HTTP
setting uses `http://`, even for a secure destination.

`NPM_CONFIG_NOPROXY`, `NPM_CONFIG_NO_PROXY` or `NO_PROXY` (also lowercase)
bypasses the proxy. Use comma- or space-separated hosts, domains or IPv6
literals. A domain such as `example.com`, `.example.com`, or `*.example.com`
matches the root and its subdomains. Equivalent IPv6 spellings match. Add a
port to restrict the exclusion (`[::1]:8080` for IPv6). Set the value to `*` to
bypass all proxies. HTTP redirects check the destination again.

Proxy URLs can use `http://`, `https://`, `socks4://`, `socks4a://`, `socks5://`,
`socks5h://` or `pac+http://`, `pac+https://`, `pac+file://`, `pac+data:` and
`pac+ftp://`. The `socks4a` and `socks5h` variants let the proxy resolve the
hostname. Ordinary HTTP(S) proxies forward plain HTTP and use CONNECT for HTTPS
and WebSockets. A PAC-selected HTTP(S) proxy uses CONNECT even for plain HTTP
requests, so that proxy must permit CONNECT to the target port. WebSocket PAC
evaluation includes the target port. A rejected CONNECT tries the next PAC
candidate without sending origin credentials to the proxy. PAC setup has a
10-second total deadline; an expired deadline does not start another candidate.
Aborting fetch or reaching its PAC deadline closes a pending HTTP(S) CONNECT
socket. For a fixed HTTPS proxy, use a [proxy-specific CA](configuration.md#private-https-proxy-ca).
For an environment proxy with a private CA, configure Node's trust store (for example,
`NODE_EXTRA_CA_CERTS`) before starting Pi rather than disabling certificate
verification.

Neither proxy mode patches global fetch or agents. For programmatic Responses
calls, a caller-provided fetch remains the final HTTP sender and must forward
`init.dispatcher` to Node fetch. If it drops the dispatcher, the extension
cannot enforce either proxy route. A cached WebSocket is not reused when the
selected proxy changes.

## Credentials on the wire

An explicit `Authorization` header overrides `apiKey`. Request headers override
model headers case-insensitively. WebSocket authentication, socket/checkpoint
identity, recovery cooldowns and compression use the effective wire credential:
changing an unused API key keeps the socket/continuation; changing effective
Authorization isolates them. Alternate `cf-aig-authorization` authentication
sends no synthetic bearer header when Authorization is absent.

Optional settings, including `responseCheckpointExclude`, pass through without
plugin defaults or native `['*']` defaults being inserted. The actual bridge
owner applies [checkpoint policy and storage](response-checkpoints.md); eligible
durable requests have stricter replay limits than ordinary auto fallback.
Stopping the host's ordinary retries after a started reference repair requires
Pi's matching shared retry consumer; automatic overflow compaction remains a
[separate recovery exception](response-checkpoints.md#reference-repair-retry-fence).
Public context normalization is used only when available on the host, preserving
system prompts and tool declarations.

Because message conversion runs inside Pi's shared `transformMessages` step,
the extension itself resolves ancestry, then drops empty-content user/assistant
messages (for example watchdog inquiry fold markers) before delegating, so
filtering cannot erase an applicable ancestry fact. On hosts with native ancestry
guards, the existing payload hook exposes only a validated bridge-owned parent
before that guard. The bridge revalidates the final payload and wire identity;
this does not turn its parent into caller authority or permit parent-free replay.

## Connection status

Run:

```text
/provider-info
```

The command reads the most recent scoped catalog result without a network
probe. It shows the actual and configured transports and the server URL.
A prior successful validation does not prove current availability. Before the first
model request, actual transport is reported as `not connected yet`.

It also prints session-scoped recovery diagnostics: the latest HTTP initial-create
and WS 101 handshake observations, and the latest actual same-response recovery
events with cursor, attempt count, structured transport error or retrieval rejection
status, origin and fallback when those facts exist. Diagnostics are reset with the
existing session socket lifecycle and never retain response IDs, credentials, or
opaque operation proofs.

Foreground retention defaults off. Set `OPENAI_API_EXTENSION_RETENTION_BASE_URL`
to the exact trusted provider base URL (including the API path) to opt in. Only
HTTPS and literal loopback HTTP are eligible. Clear the variable to disable new
offers. For compatible streaming SSE and auto-mode requests, an
initial create offer is `X-Responses-Retention: v1` and carries no operation
proof. A confirming HTTP 200 or WS 101 carries exactly
`X-Responses-Retention: v1; grace=300` plus one opaque `X-Responses-Operation`
proof (32 random bytes, base64url without padding, 43 characters). Missing or
duplicate fields, malformed proof, or an early unaccompanied HTTP 200 are
unconfirmed. Strict WS, `store:false` and explicit background mode do not opt in.
After a confirmed create and a complete response ID and cursor, a transient loss
can resume inside the current invocation via a same-origin GET. This uses the
existing retry budget. A WS-origin GET is `SSE/recovery`. Cancellation requests
an authenticated stop; an unknown ID is not evidence of expiration. A new Pi
invocation cannot claim a previous turn from a session ID or matching prompt.

The trusted URL alone does **not** override `store:false`. In the tested Pi SDK,
explicit SSE sets `store:false` by default, so neither entry point offers retention
unless the caller permits storage. Auto mode with the existing checkpoint policy
sent `store:true` in the loopback control. Check `/provider-info` for `not offered`
(with a reason), `offered, not confirmed`, or `offered and confirmed`. A recovery
GET has its own outcome, independent of the initial negotiation.

## Request compression

Lossless HTTP and WebSocket compression uses the shared transport package on
stock Pi, or the host's complete set of compression helpers when available.
Neither path changes model input or image quality. The default Working label
keeps directions explicit, for example `SSE ↑Zstd` for upload compression,
`SSE ↓gzip` for a compressed response, or `WS/continuation ⇄DEFLATE` for
negotiated WebSocket frame compression; uncompressed requests keep the original protocol label.
See [request compression](request-compression.md) for policy and limits.

## Response checkpoints

Cached transports can resume stored state across reconnects or session restarts.
Eligible requests ask for remote `store: true` by default; check the service's
retention policy or opt out with `responseCheckpointExclude: ["*"]`. See
[checkpoint settings, privacy and recovery](response-checkpoints.md) and the
[native Pi counterpart](https://github.com/xz-dev/pi/blob/main/docs/downstream-changes.md#response-checkpoints).
