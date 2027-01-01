# Configuration

Credentials, base URL, catalog refresh, proxy routing, and per-model overrides
for the `openai-api-extension` provider.

The extension registers a complete Pi-native provider. Pi owns credentials,
model refresh, persistence, offline restore, cancellation, and request-time
endpoint selection. Models are discovered from `GET {baseUrl}/models` on Pi's
provider refresh: `/login`, interactive background refresh, or
`pi --refresh --list-models`. Which models are registered is described in
[model metadata](model-metadata.md#upstream-catalog-and-registration).

The request and snapshot scope use the same `client_version`. Pi builds named
`X.Y.Z-xz.<number>.<number>.g<hex>` use `X.Y.Z`, so switching builds of that
release preserves the snapshot and ETag. Other versions are sent unchanged.
After upgrading from a full-build scope, run `pi --refresh --list-models`
once to populate the new scope.

Set `OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH=1` before starting Pi
if a gateway mishandles conditional requests. Online refreshes then omit
`If-None-Match` and compile each successful 200 response. Offline startup still
uses only a compatible snapshot. An authorization denial still removes cached
rows. Unset the variable and restart Pi to restore conditional refresh.

## Credentials

### `/login` (recommended)

```text
/login openai-api-extension
```

Prompts for the gateway base URL and API key, validates the pair against
`GET {baseUrl}/models`, and stores one API-key credential in
`~/.pi/agent/auth.json`. The API key uses Pi's secret prompt; the base URL is
stored as provider-scoped credential metadata. `/logout openai-api-extension`
removes both.

### Environment variables

The provider remains visible for `/login` when unconfigured, but exposes no
models. Environment values override stored `/login` fields independently.

```bash
export OPENAI_API_EXTENSION_BASE_URL="https://your-gateway.example.com/v1"
export OPENAI_API_EXTENSION_API_KEY="sk-..."
```

> The dedicated `OPENAI_API_EXTENSION_*` prefix avoids colliding with the
> official OpenAI provider's environment variables.

## Plugin proxy

To route only this extension's gateway traffic through a fixed proxy, add the
optional top-level `proxy` key to `openai-api-extension.yaml` in your Pi agent
directory (`~/.pi/agent` by default). This can be the entire file or sit alongside
your existing model metadata rules:

```yaml
proxy: "http://127.0.0.1:7890"
```

Use a fixed URL with a scheme and host: `http://`, `https://`, `socks://`,
`socks4://`, `socks4a://`, `socks5://`, or `socks5h://`. PAC URLs are not
supported for this key. If the URL contains a username or password, the YAML
stores it in plain text. Restrict the file to your account (for example,
`chmod 600 ~/.pi/agent/openai-api-extension.yaml` on Unix).

`/provider-info` shows the fixed proxy scheme, host, port and whether a custom CA is loaded. It omits proxy credentials.

The extension reads the proxy setting when it loads. After adding or changing
it, run `/reload` if Pi discovers the extension automatically, or restart Pi.
To turn off the fixed proxy, delete `proxy` and its CA setting and reload or restart; do
not set it to an empty string or `null`. New requests then return to their
previous routing behavior, which may still use an environment proxy.
See [fixed proxy routing](transports.md#fixed-proxy) for what it covers.

### Private HTTPS proxy CA

For a fixed `https://` proxy, choose **one** of these options:

```yaml
proxy: "https://proxy.example.com:4433"
proxy_ca_file: "gateway-proxy-ca.pem"
```

Paths are absolute or relative to the YAML directory. On Windows, use forward
slashes or single-quoted paths. To distribute a single YAML file, replace the
`proxy_ca_file` line with `proxy_ca_base64: "..."`. Generate its value in
PowerShell with `[Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path .\gateway-proxy-ca.pem).Path))`.

Supply one CA certificate (PEM or DER), never a private key. The CA replaces
trust roots only for the TLS connection to this proxy, including WebSocket
and HTTP/SSE requests. It does not change gateway or process trust. Invalid
settings block gateway traffic. Reload Pi after changing the file or YAML.
The gateway URL and API key still come from `/login` or the environment.

## First refresh and offline behavior

With env-based or stored `/login` credentials, no discovery runs at startup:
the extension loads instantly, Pi restores the last persisted catalog
(without network), and interactive sessions refresh it in the background.
On a fresh install with no persisted catalog, plain `--list-models` shows
nothing for this provider — run `pi --refresh --list-models` once for the
initial discovery and whenever you want to force an update. If discovery
fails, Pi retains the last persisted catalog; offline startup restores it
without network access.

`/login` is not blocked by catalog quality: an invalid proxy configuration or
a failed gateway validation (unreachable gateway, invalid API key, non-models
payload) fails login. If the gateway connects but the catalog is unusable, the
key is saved and the problem is reported where it belongs — model-list refresh.
Pi's `/model` overlay only names the provider; catalog and metadata diagnostics
surface as transient native notifications (or stderr without a UI) — never as
session entries.

## Per-model overrides

Pi composes `~/.pi/agent/models.json` above registered providers. Use it only
to override a catalog-derived map, not to invent the default tiers. Pi's
`models.json` `modelOverrides` always applies last — after source selection
and this extension's own rule `overrides`.

Model metadata config (source chains, rules, `overrides`) lives in
`~/.pi/agent/openai-api-extension.yaml`; see
[model metadata](model-metadata.md).

## Function tool strictness

Newly mapped Responses models declare `compat.supportsStrictMode: true`.
This tells Pi the endpoint accepts the `strict` field; it does not force all
functions into strict mode. In the same request, a regular function gets
`strict: false` (its optional parameters stay optional), while a function that
requires strict sampling and has a compatible schema gets `strict: true`.

If a gateway rejects the `strict` field, add a matching rule to the `models`
list in `~/.pi/agent/openai-api-extension.yaml`:

```yaml
models:
  - match: "legacy-*"
    overrides:
      compat:
        supportsStrictMode: false
```

Use the gateway's public model IDs for `match`. With this override Pi omits
`strict` for regular functions instead of sending `strict: false`; a tool that
requires strict sampling cannot use it on that model. After updating the
extension or its rules, run `pi --refresh --list-models` to rebuild the
catalog. Do not edit the generated catalog.

## Connection status

Run:

```text
/provider-info
```

The command shows the plugin package version and running Pi version, even before
login. It reports the last transport used, Pi's configured transport, server URL,
last catalog validation and model count without probing the gateway. An offline
snapshot or cancelled refresh does not confirm or rule out connectivity. Before
the first model request, actual transport is reported as `not connected yet`.
The command never prints the API key.
