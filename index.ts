/**
 * Pi provider for OpenAI-compatible gateways exposing the Responses API.
 *
 * Configuration (environment values override stored fields independently):
 * - /login openai-api-extension
 * - OPENAI_API_EXTENSION_BASE_URL / OPENAI_API_EXTENSION_API_KEY
 * - OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH=1 skips HTTP validators, not scoped offline restore.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import * as piAI from "@earendil-works/pi-ai";
import {
  type ApiKeyAuth,
  type ApiKeyCredential,
  type AuthContext,
  type AuthResult,
  type Context,
  type Message,
  type Model,
  type ModelsStoreEntry,
  type Provider,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { createEnvironmentProxyFetch } from "pi-extension-utils/transport";
import { adoptResponseAncestry, checkpointAncestors, checkpointCandidate, checkpointsEnabled, sharedCheckpointEndpoint, encodeCheckpointOutput, responseAncestry, type CheckpointOptions,
  type ResponseAncestryState } from "./src/checkpoint-adapter.ts";
import { compileCatalogInWorker, type CompileDeps } from "./src/metadata-compile.ts";
import { readVersionFromDisk, selectDataSource } from "./src/metadata-packages.ts";
import {
  externalFields,
  fieldIsMissing,
  makeResolver,
  mergePatch,
  MetadataConfigError,
  normalizeFields,
  type CompiledCatalog,
  type CompiledModel,
  type MetadataFields,
  type ModelSelection,
} from "./src/model-metadata.ts";
import { PLUGIN_CONFIG_FILE } from "./src/metadata-config.ts";
import { loadProxyConfig, parsePluginMetadataConfig } from "./src/plugin-config.ts";
import { selectModels } from "./src/metadata-glob.ts";
import { renderCompiledCatalog } from "./src/metadata-view.ts";
import { formatPluginOutput, notifyPlugin } from "./src/notification.ts";
import { createMetadataCommands, type MetadataCommandOptions } from "./src/metadata-commands.ts";
import { writeMetadataTempFile } from "./src/metadata-tmpfile.ts";
import {
  createResponsesWebSocketBridge,
  getActualResponsesTransport,
  redactAssistantStream,
  type RequestFooter,
  type ResponseReplayOwnership,
  type ResponsesWebSocketBridge,
  wrapResponsesWebSocketStream,
} from "./src/responses-websocket-fetch.ts";
import { createNetworkRecoveryBudget, isBackgroundReplayGet, isTransientNetworkError, observeSseNetworkResponse,
  type BridgeNetworkFailure, type NetworkRetryDelayMs } from "./src/network-recovery.ts";
import { wrapNetworkRecoveryStream, type NetworkRecoveryAttempt } from "./src/recovery-stream.ts";
import { formatRecoveryDiagnostics, sanitizeRecoveryDiagnostic } from "./src/recovery-observability.ts";

const PROVIDER = "openai-api-extension";
const PLUGIN_VERSION = readVersionFromDisk(dirname(fileURLToPath(import.meta.url))) || "unknown";
// Newer hosts require transcript-normalized tools/system messages; stock has no normalizer.
const normalizeContext = (piAI as typeof piAI & { normalizeContext?: (context: Context) => Context }).normalizeContext;

/**
 * Drop messages whose content is empty or whitespace-only before delegating to
 * Pi's Responses adapter. Extension-injected custom messages (for example
 * watchdog inquiry fold markers) surface here as empty user messages, which
 * some gateways reject (Gemini-style `contents.parts must not be empty`).
 * Kept regardless of emptiness:
 * - system messages: their content and control metadata must reach Pi unchanged
 * - toolResult messages: they answer tool calls and must not be dropped
 * - assistant messages with tool calls: dropping them would orphan tool results
 * - blocks carrying signatures (textSignature/thinkingSignature, including
 *   redacted thinking): providers require them echoed back
 * Unknown block types are kept for the downstream adapter to decide.
 */
function isEmptyContent(message: Message): boolean {
  if (message.role !== "user" && message.role !== "assistant") return false;
  if (message.role === "user") {
    if (typeof message.content === "string") return message.content.trim().length === 0;
    return message.content.every((block) => block.type === "text" && block.text.trim().length === 0);
  }
  return message.content.every((block) => {
    if (block.type === "toolCall") return false;
    if (block.type === "text") return !block.textSignature && block.text.trim().length === 0;
    if (block.type === "thinking") return !block.thinkingSignature && block.thinking.trim().length === 0;
    return false;
  });
}

export function dropEmptyMessages(messages: Message[]): Message[] {
  return messages.filter((message) => !isEmptyContent(message));
}
const PROVIDER_NAME = "OpenAI API Extension";
const ENV_BASE_URL = "OPENAI_API_EXTENSION_BASE_URL";
const ENV_API_KEY = "OPENAI_API_EXTENSION_API_KEY";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const CONNECTION_TIMEOUT_MS = 15_000;

/** Warm catalog refresh waits no longer than this or the caller deadline. */
export function warmCatalogDeadline(now: number, callerDeadline?: number): number {
  const ceiling = now + CONNECTION_TIMEOUT_MS;
  return callerDeadline === undefined ? ceiling : Math.min(ceiling, callerDeadline);
}
/** Ported omniroute fallback: gateways may omit limits; never reject the catalog for it. */
const DEFAULT_CONTEXT_WINDOW = 128_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

export function catalogClientVersion(version: string): string {
  return version.replace(/^(\d+\.\d+\.\d+)-xz\.\d+\.\d+\.g[0-9a-f]+$/, "$1");
}

function catalogUrl(baseUrl: string, clientVersion: string) {
  const url = new URL(`${baseUrl}/models`);
  url.searchParams.set("client_version", catalogClientVersion(clientVersion));
  return url;
}

function catalogInputs(deps?: CompileDeps) {
  return { text: readPluginConfig(), source: selectDataSource({ agentDir: deps?.agentDir ?? getAgentDir() }) };
}

/** Bump the projection revision when mapping a gateway row to a Pi model changes. */
export function catalogScope(baseUrl: string, apiKey: string, clientVersion = VERSION, proxy?: PluginProxySnapshot, inputs = catalogInputs()): string {
  const { text, source } = inputs;
  return createHash("sha256").update(JSON.stringify([
    PROVIDER, "openai-responses/v1", catalogUrl(baseUrl, clientVersion).href, apiKey, text,
    // The loaded transport can differ from a proxy edit on disk until the next reload.
    proxy?.fixedProxy, proxy?.proxyCa,
    source.source, source.generation, source.modelsDev?.version, source.modelparams?.version,
  ])).digest("hex");
}

function currentCatalogScope(baseUrl: string, apiKey: string, deps?: CompileDeps, proxy?: PluginProxySnapshot): string | undefined {
  try {
    return catalogScope(baseUrl, apiKey, VERSION, proxy, catalogInputs(deps));
  } catch {
    // An unreadable projection cannot authorize fallback or diagnostics.
    return undefined;
  }
}

function isCatalogDenial(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /^Model discovery failed: HTTP (?:401|403)\b/.test(message) || message === "Model discovery failed: HTTP 404";
}

function catalogRecord(models: readonly GatewayModel[], checkedAt: number, scope: string, etag?: string): ModelsStoreEntry {
  return { models, checkedAt, ...(etag ? { etag } : {}), scope } as ModelsStoreEntry;
}

/** Normalizes a user-supplied base URL: trims, strips trailing slashes, http(s) only. */
export function normalizeBaseUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim().replace(/\/+$/, "");
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

const REASONING_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

type UpstreamModel = {
  id?: unknown;
  slug?: unknown;
  name?: unknown;
  display_name?: unknown;
  type?: unknown;
  context_window?: unknown;
  context_length?: unknown;
  max_tokens?: unknown;
  max_output_tokens?: unknown;
  max_completion_tokens?: unknown;
  input_modalities?: unknown;
  output_modalities?: unknown;
  supported_reasoning_levels?: unknown;
  capabilities?: unknown;
};

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Model kinds Pi's chat catalog cannot use (ported from omniroute-pi-extension). */
const NON_CHAT_TYPES = new Set(["embedding", "image", "video", "audio"]);

function identifierSegments(value: string): string[] {
  return value
    .trim()
    .toLowerCase()
    .split(/[\/:\-_]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/** Entry identity used for both filtering and mapping: id (id/slug) plus display name. */
function entryIdentity(row: UpstreamModel): { id: string; name: string } | undefined {
  const id = [row.id, row.slug].find((value): value is string => typeof value === "string" && value.trim() !== "")?.trim();
  if (!id) return undefined;
  const name =
    [row.name, row.display_name].find((value): value is string => typeof value === "string" && value.trim() !== "")
      ?.trim() ?? id;
  return { id, name };
}

/** Keeps only conversational text models (Pi chat usage); drops unambiguous non-chat kinds. */
export function isConversationalTextModel(row: UpstreamModel): boolean {
  const identity = entryIdentity(row);
  if (!identity) return false;
  const type = typeof row.type === "string" ? row.type.trim().toLowerCase() : "";
  if (type && NON_CHAT_TYPES.has(type)) return false;
  if (Array.isArray(row.output_modalities) && row.output_modalities.length > 0) {
    const outputs = row.output_modalities.filter((value): value is string => typeof value === "string");
    if (outputs.length > 0 && !outputs.some((modality) => modality.trim().toLowerCase() === "text")) return false;
  }
  for (const value of [identity.id, identity.name]) {
    const segments = identifierSegments(value);
    if (segments.some((segment) => NON_CHAT_TYPES.has(segment))) return false;
  }
  return true;
}

function parseEfforts(value: unknown): ReasoningEffort[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const effort = typeof item === "string" ? item : isRecord(item) ? item.effort : undefined;
    const normalized = typeof effort === "string" ? effort.trim().toLowerCase() : undefined;
    return normalized && REASONING_EFFORTS.has(normalized) ? [normalized as ReasoningEffort] : [];
  });
}

function thinkingLevelMap(efforts: ReasoningEffort[]) {
  const available = new Set(efforts);
  if (![...available].some((effort) => effort !== "none")) return undefined;
  return {
    off: null,
    minimal: available.has("low") ? "low" : null,
    low: available.has("low") ? "low" : null,
    medium: available.has("medium") ? "medium" : null,
    high: available.has("high") ? "high" : null,
    xhigh: available.has("xhigh") ? "xhigh" : null,
    max: available.has("max") ? "max" : null,
  };
}

export type GatewayModel = Model<"openai-responses">;

/**
 * Maps an OpenAI-compatible /models payload entry to a Pi model.
 * `enriched` supplies already-merged metadata fields (canonical names);
 * when absent the raw upstream row itself is used.
 */
export function mapModel(
  entry: unknown,
  baseUrl = DEFAULT_BASE_URL,
  enriched?: Readonly<Record<string, unknown>>,
): GatewayModel | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const row = entry as UpstreamModel;
  const identity = entryIdentity(row);
  if (!identity) return undefined;
  // Canonical metadata fields, in alias-preference order. Enriched fields (if
  // provided) carry the same canonical names produced by model-metadata.ts.
  const meta = enriched ?? (row as Readonly<Record<string, unknown>>);
  const pick = (...keys: string[]) => keys.map((key) => meta[key]).find((value) => value !== undefined && value !== null);
  const contextWindow = num(pick("context_window", "context_length")) ?? DEFAULT_CONTEXT_WINDOW;
  const maxTokens = num(pick("max_output_tokens", "max_completion_tokens", "max_tokens"));
  // Ported omniroute semantics: a gateway entry without declared limits uses the
  // default context window instead of rejecting the whole catalog. Defaults fill
  // last so source ordering sees real missing values.
  const resolvedMaxTokens = maxTokens ?? contextWindow;
  // capabilities.effort_tiers is raw UPSTREAM data: only the unenriched
  // direct-mapping path may read it. A resolved chain without @self must not
  // recover upstream capability fields through this nested back door.
  const effortTiers =
    enriched === undefined && isRecord(row.capabilities) ? row.capabilities.effort_tiers : undefined;
  const map = thinkingLevelMap(
    parseEfforts(pick("supported_reasoning_levels") ?? effortTiers),
  );
  const inputModalities = pick("input_modalities");
  // The display name follows the chain like any field (`name` = name/display_name);
  // without a chain-selected name it falls back to the public id. Overrides apply later.
  return {
    id: identity.id,
    name: firstString(pick("name", "display_name")) ?? identity.id,
    provider: PROVIDER,
    api: "openai-responses",
    compat: { supportsStrictMode: true },
    baseUrl,
    reasoning: map !== undefined,
    ...(map ? { thinkingLevelMap: map } : {}),
    input: Array.isArray(inputModalities) && inputModalities.includes("image") ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: resolvedMaxTokens,
  };
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "")?.trim();
}

type PluginProxySnapshot = Readonly<{ proxyCa?: string } & ({ fixedProxy?: string; error?: never } | { error: string; fixedProxy?: never })>;

function readPluginConfig(): string | undefined {
  try {
    return readFileSync(join(getAgentDir(), PLUGIN_CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new MetadataConfigError(PLUGIN_CONFIG_FILE, "could not read configuration file");
  }
}

async function readPluginProxySnapshot(): Promise<PluginProxySnapshot> {
  try {
    return await loadProxyConfig(readPluginConfig(), getAgentDir());
  } catch (error) {
    const reason = error instanceof MetadataConfigError ? error.message : "could not determine proxy configuration";
    return { error: `Proxy configuration: ${reason}` };
  }
}

function blockedGatewayStream(model: GatewayModel, snapshot?: PluginProxySnapshot): piAI.AssistantMessageEventStream | undefined {
  if (!snapshot?.error) return undefined;
  const stream = piAI.createAssistantMessageEventStream();
  stream.push({ type: "error", reason: "error", error: {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: snapshot.error,
    timestamp: Date.now(),
  } });
  return stream;
}

export type CatalogStatus = {
  outcome: "304" | "200" | "cached" | "unavailable";
  scope: string;
  at?: number;
  checkedAt?: number;
  source: "network" | "snapshot" | "none";
  stage: "headers" | "body" | "decode" | "compile" | "publish" | "complete" | "offline";
  encoding?: string;
  count: number;
  etag: boolean;
  encodedBytes: number | null;
  decodedBytes: number | null;
  headersMs: number | null;
  bodyMs: number | null;
  compileMs: number | null;
  totalMs: number | null;
  configError?: string;
  cancelled?: boolean;
  failure?: string;
};

type FetchMetrics = Pick<CatalogStatus, "encoding" | "stage" | "encodedBytes" | "decodedBytes" | "headersMs" | "bodyMs" | "compileMs">;
function newMetrics(): FetchMetrics {
  return { stage: "headers", encodedBytes: null, decodedBytes: null, headersMs: null, bodyMs: null, compileMs: null };
}

const catalogStatus = new WeakMap<Provider<"openai-responses">, CatalogStatus>();

export function readCatalogStatus(provider: Provider<"openai-responses">, scope?: string): CatalogStatus | { outcome: "unavailable" } {
  const status = catalogStatus.get(provider);
  return status && (scope === undefined || status.scope === scope) ? { ...status } : { outcome: "unavailable" };
}

function catalogFailure(error: unknown): string {
  const status = /^Model discovery failed: HTTP (\d{3})\b/.exec(errorMessage(error));
  if (status) return `HTTP ${status[1]}`;
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return isAbortError(error) ? "aborted" : "catalog refresh failed";
}

export function formatCatalogStatus(status: CatalogStatus | { outcome: "unavailable" }): string[] {
  if (!("scope" in status)) return ["Catalog: unavailable", "Models: 0"];
  const timed = (value: number | null, skipped: boolean) => skipped ? "skipped" : value === null ? "unknown" : `${value}ms`;
  const sized = (value: number | null, skipped: boolean) => skipped ? "skipped" : value === null ? "unknown" : String(value);
  const skippedBody = status.outcome === "304";
  const stamp = (value?: number) => value !== undefined && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : "unknown";
  return [
    `Catalog: ${status.outcome}`,
    `Source: ${status.source}; stage: ${status.stage}`,
    `Last attempt: ${status.stage === "offline" ? "none (offline)" : stamp(status.at)}`,
    `Last validation: ${stamp(status.checkedAt)}`,
    `Models: ${status.count}`,
    `Catalog age: ${status.checkedAt === undefined ? "unknown" : `${Math.max(0, Date.now() - status.checkedAt)}ms`}`,
    `ETag: ${status.etag ? "present" : "absent"}`,
    `Encoding: ${status.encoding ?? "unknown"}`,
    `Encoded bytes: ${sized(status.encodedBytes, false)}`,
    `Decoded bytes: ${sized(status.decodedBytes, skippedBody)}`,
    `Headers: ${timed(status.headersMs, false)}`,
    `Body: ${timed(status.bodyMs, skippedBody)}`,
    `Compile: ${status.outcome === "304" ? "skipped" : timed(status.compileMs, false)}`,
    `Total: ${timed(status.totalMs, false)}`,
    ...(status.configError ? [`Metadata: ✗ config error: ${status.configError}`] : []),
  ];
}

function coldCatalogFailure(error: unknown, stage: string): Error {
  const detail = sanitizeRecoveryDiagnostic(error);
  const timeout = /\b(?:TimeoutError|ETIMEDOUT|UND_ERR_\w+_TIMEOUT)\b/.test(detail);
  const code = /\bcode=(\w+)/.exec(detail)?.[1];
  const failure = timeout ? "timed out" : "failed due to a transport interruption";
  const diagnostic = new Error(`Model discovery ${failure} (${stage}${code ? `, ${code}` : ""}); no compatible cached catalog. Retry pi --refresh --list-models.`);
  if (timeout) diagnostic.name = "TimeoutError";
  return diagnostic;
}

/** Fetches the raw gateway catalog after checking the loaded proxy configuration. */
export async function fetchCatalog(
  baseUrl: string, apiKey: string, signal?: AbortSignal, proxySnapshot?: PluginProxySnapshot, validator?: string,
  metrics?: FetchMetrics,
  cold = false,
): Promise<{ entries: unknown[]; etag?: string } | null> {
  if (proxySnapshot?.error) throw new Error(proxySnapshot.error);
  const fixedProxy = proxySnapshot?.fixedProxy;
  const send = fixedProxy === undefined ? fetch : createEnvironmentProxyFetch(fetch, undefined, fixedProxy, proxySnapshot?.proxyCa);
  const url = catalogUrl(baseUrl, VERSION);
  const started = Date.now();
  const response = await send(url, {
    headers: { Authorization: `Bearer ${apiKey}`, ...(validator ? { "If-None-Match": validator } : {}) },
    redirect: "error",
    signal,
  }).catch((error) => {
    if (cold && !signal?.aborted) throw coldCatalogFailure(error, "headers");
    if (fixedProxy === undefined) throw error;
    signal?.throwIfAborted();
    throw new Error("Model discovery request through the configured proxy failed");
  });
  if (metrics) {
    metrics.headersMs = Date.now() - started;
    const coding = response.headers.get("content-encoding")?.trim().toLowerCase();
    if (coding && ["identity", "gzip", "br", "deflate", "zstd"].includes(coding)) metrics.encoding = coding;
    else if (!coding && response.status !== 304) metrics.encoding = "identity";
  }
  if (response.status === 304) {
    await response.body?.cancel().catch(() => undefined);
    if (!validator) throw new Error("Model discovery returned 304 without a local catalog");
    if (metrics) metrics.encodedBytes = 0;
    return null;
  }
  if (response.status !== 200) {
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Model discovery failed: HTTP ${response.status}`);
    }
    // A proxy response may echo authentication information.
    if (fixedProxy !== undefined) throw new Error(`Model discovery failed: HTTP ${response.status}`);
    const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 160);
    const safeBody = apiKey ? body.split(apiKey).join("[REDACTED]") : body;
    throw new Error(`Model discovery failed: HTTP ${response.status}${safeBody ? `: ${safeBody}` : ""}`);
  }
  if (metrics) metrics.stage = "body";
  const bodyStarted = Date.now();
  const text = await response.text().catch((error) => {
    if (cold && !signal?.aborted) throw coldCatalogFailure(error, "body");
    if (fixedProxy === undefined) throw error;
    signal?.throwIfAborted();
    throw new Error("Model discovery did not return valid JSON");
  });
  if (metrics) {
    metrics.bodyMs = Date.now() - bodyStarted;
    metrics.decodedBytes = Buffer.byteLength(text);
    const encoded = response.headers.get("content-length");
    if (encoded && /^\d+$/.test(encoded) && Number.isSafeInteger(Number(encoded))) metrics.encodedBytes = Number(encoded);
    metrics.stage = "decode";
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    if (fixedProxy === undefined) throw error;
    signal?.throwIfAborted();
    throw new Error("Model discovery did not return valid JSON");
  }
  if (fixedProxy !== undefined && catalogReflectsProxyCredentials(payload, fixedProxy)) {
    throw new Error("Model discovery returned proxy authentication information");
  }
  const entries =
    typeof payload === "object" && payload !== null
      ? ((payload as { models?: unknown; data?: unknown }).models ?? (payload as { data?: unknown }).data)
      : undefined;
  if (!Array.isArray(entries)) {
    throw new Error("Model discovery did not return a Codex or OpenAI model catalog");
  }
  const etag = response.headers.get("etag") ?? undefined;
  return etag ? { entries, etag } : { entries };
}

/**
 * Maps a raw catalog atomically for Pi chat usage: non-conversational entries
 * (embedding/image/video/audio) are filtered before mapping, so their missing
 * capability limits never reject the catalog; any remaining unusable entry
 * still rejects the whole list, never a partial one.
 */
/**
 * Maps a raw catalog atomically for Pi chat usage. `resolveMetadata`, when
 * provided, returns the merged metadata fields for a public id (upstream row
 * is the second argument) for the enrichment chain; it runs before default
 * filling so fill-only can see real missing values.
 */
export function mapCatalog(
  entries: readonly unknown[],
  baseUrl = DEFAULT_BASE_URL,
  resolveMetadata?: (publicId: string, row: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
): GatewayModel[] {
  const models = entries
    .flatMap((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error("Model discovery returned an invalid catalog entry");
      }
      const row = entry as UpstreamModel;
      if (!entryIdentity(row)) throw new Error("Model discovery returned an invalid catalog entry");
      if (!isConversationalTextModel(row)) return [];
      const enriched = resolveMetadata?.(entryIdentity(row)!.id, row as Readonly<Record<string, unknown>>);
      const model = mapModel(entry, baseUrl, enriched);
      if (!model) throw new Error("Model discovery returned an invalid catalog entry");
      return [model];
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  if (models.length === 0) throw new Error("Model discovery returned no usable models");
  return models;
}

/** Fetches and maps the gateway catalog atomically; throws on transport, shape, or entry-level failures. */
export async function fetchModels(
  baseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
  resolveMetadata?: (publicId: string, row: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
): Promise<GatewayModel[]> {
  const fetched = await fetchCatalog(baseUrl, apiKey, signal);
  if (fetched === null) throw new Error("Model discovery returned 304 without a local catalog");
  return mapCatalog(fetched.entries, baseUrl, resolveMetadata);
}

/** Record sources the Pi plugin registers: `@self` = the model's upstream row. */
const PI_RECORD_SOURCES = ["@self"] as const;

export type CatalogEnrichment = {
  models: GatewayModel[];
  /** Human-readable one-line notes: ignored config fields and degraded sources. */
  notes: string[];
  /** Warning-level notes (e.g. include_models hid every model). */
  warnings: string[];
};

/**
 * The enriched-catalog path shared by login validation and refreshModels.
 * Reads the YAML config once per call, compiles config+data inside the Worker, then
 * maps the upstream catalog against the compiled entries.
 * - Missing config file = empty config (built-in default chain applies).
 * - MetadataConfigError propagates: callers keep the previous catalog and
 *   must not surface it as an auth failure.
 * - Unloadable data packages degrade only their own site's entries.
 * - Caller-abort propagates; an aborted compile never publishes.
 */
export async function enrichCatalog(
  entries: readonly unknown[],
  baseUrl: string,
  signal: AbortSignal | undefined,
  deps?: CompileDeps,
  inputs = catalogInputs(deps),
): Promise<CatalogEnrichment> {
  const config = parsePluginMetadataConfig(inputs.text, { recordSources: PI_RECORD_SOURCES });
  // Validate identity and filter non-chat entries first so an embedding
  // model's conflicting creator can't block chat-model compilation.
  const chatEntries: { entry: unknown; id: string }[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("Model discovery returned an invalid catalog entry");
    }
    const row = entry as UpstreamModel;
    const identity = entryIdentity(row);
    if (!identity) throw new Error("Model discovery returned an invalid catalog entry");
    if (!isConversationalTextModel(row)) continue;
    chatEntries.push({ entry, id: identity.id });
  }
  // include_models runs before compilation: hidden ids never reach the
  // Worker and their upstream rows are never read.
  const selection = selectModels(config, chatEntries.map((item) => item.id));
  signal?.throwIfAborted();
  const compiled = (await compileCatalogInWorker(config, selection.kept, deps, signal, inputs.source)).catalog;
  return mapCompiledCatalog(entries, baseUrl, compiled, selection);
}

/**
 * Maps upstream entries against a compiled catalog: metadata merge, mapModel,
 * then RFC 7396 overrides on the final Pi model. Ids hidden by `selection`
 * are skipped; when every model is hidden the empty catalog is valid and a
 * warning says so.
 */
export function mapCompiledCatalog(
  entries: readonly unknown[],
  baseUrl: string,
  compiled: CompiledCatalog,
  selection?: ModelSelection,
): CatalogEnrichment {
  const hidden = new Set(selection?.hidden.map((item) => item.id));
  // `@self` reads the model's own upstream row by reference; no copies.
  const rows = new Map<string, Readonly<Record<string, unknown>>>();
  const resolver = makeResolver(compiled, { "@self": (publicId) => rows.get(publicId) });
  const models = entries
    .flatMap((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error("Model discovery returned an invalid catalog entry");
      }
      const row = entry as UpstreamModel;
      const identity = entryIdentity(row);
      if (!identity) throw new Error("Model discovery returned an invalid catalog entry");
      if (!isConversationalTextModel(row) || hidden.has(identity.id)) return [];
      rows.set(identity.id, row as Readonly<Record<string, unknown>>);
      const enriched = resolver.resolve(identity.id) ?? normalizeFields(row as Readonly<Record<string, unknown>>);
      const model = mapModel(entry, baseUrl, enriched);
      if (!model) throw new Error("Model discovery returned an invalid catalog entry");
      for (const patch of resolver.overridePatches(identity.id)) {
        mergePatch(model as unknown as Record<string, unknown>, patch);
      }
      return [model];
    })
    .sort((left, right) => left.id.localeCompare(right.id));
  rows.clear();
  const warnings: string[] = [];
  if (models.length === 0) {
    if (hidden.size === 0) throw new Error("Model discovery returned no usable models");
    warnings.push(`include_models hid all ${hidden.size} models; the published catalog is empty`);
  }
  const notes = compiled.warnings.length > 0
    ? [`ignored unsupported fields: ${compiled.warnings.join(", ")}`]
    : [];
  if (compiled.sourceWarning) notes.push(`metadata data fallback: ${compiled.sourceWarning}`);
  for (const item of compiled.degraded) {
    const scope = item.scope ? ` ${item.scope}` : "";
    notes.push(`metadata source ${item.site}${scope} unavailable (${item.reason}); its declared entries were skipped`);
  }
  const categories = matchCategories(compiled.models);
  const enabled = categories.complete + categories.partial + categories.unmatched;
  if (enabled > 0 && (categories.partial > 0 || categories.unmatched > 0)) {
    notes.push(
      `metadata match: ${categories.complete} complete, ${categories.partial} partial-source-missing, ` +
        `${categories.unmatched} unmatched of ${enabled} enabled` +
        (categories.disabled > 0 ? ` (${categories.disabled} with external chain disabled)` : ""),
    );
  }
  return { models, notes, warnings };
}

/**
 * Capability keys that count as real external metadata; a `name`-only record
 * is not a capability hit.
 */
const CAPABILITY_KEYS = new Set([
  "context_window",
  "max_input_tokens",
  "max_output_tokens",
  "supported_reasoning_levels",
  "default_reasoning_level",
  "input_modalities",
  "output_modalities",
]);

/** True when the compiled model gained at least one valid capability field. */
function hasCapabilityField(model: CompiledModel): boolean {
  const fields = externalFields(model);
  return Object.keys(fields).some(
    (key) => CAPABILITY_KEYS.has(key) && !fieldIsMissing(key, fields[key]),
  );
}

/**
 * Per-model match categories over the compiled catalog. Models with an
 * enabled external chain are complete (external capability fields, nothing
 * unresolved), partial-source-missing (external capability fields but some
 * entry unresolved), or fully unmatched (no external capability field at
 * all). Upstream (@self) values never count as an external hit. Models whose
 * effective chain declares no external source are counted separately as
 * disabled — never as match failures. The four buckets are mutually
 * exclusive and conservative.
 */
export function matchCategories(models: readonly CompiledModel[]): {
  complete: number;
  partial: number;
  unmatched: number;
  disabled: number;
} {
  const out = { complete: 0, partial: 0, unmatched: 0, disabled: 0 };
  for (const model of models) {
    if (!model.externalChain) {
      out.disabled += 1;
    } else if (!hasCapabilityField(model)) {
      out.unmatched += 1;
    } else if (model.unresolved.length > 0) {
      out.partial += 1;
    } else {
      out.complete += 1;
    }
  }
  return out;
}

/**
 * Per-report note filter: a note identical to one in the immediately previous
 * report is suppressed; a note that dropped out of a report may reappear.
 * Returned function is stateful across reports.
 */
export function makeConsecutiveNoteDedupe(): (notes: readonly string[]) => string[] {
  let previous: ReadonlySet<string> = new Set();
  return (notes) => {
    const fresh = notes.filter((note) => !previous.has(note));
    previous = new Set(notes);
    return fresh;
  };
}

export async function fetchEnrichedCatalog(
  baseUrl: string,
  apiKey: string,
  signal: AbortSignal | undefined,
  deps?: Parameters<typeof compileCatalogInWorker>[2],
  proxySnapshot?: PluginProxySnapshot,
  validator?: string,
  metrics?: FetchMetrics,
  inputs = catalogInputs(deps),
  cold = false,
): Promise<(CatalogEnrichment & { etag?: string }) | null> {
  const fetched = await fetchCatalog(baseUrl, apiKey, signal, proxySnapshot, validator, metrics, cold);
  if (fetched === null) return null;
  if (metrics) metrics.stage = "compile";
  const compileStarted = Date.now();
  const enriched = await enrichCatalog(fetched.entries, baseUrl, signal, deps, inputs);
  if (metrics) metrics.compileMs = Date.now() - compileStarted;
  return { ...enriched, ...(fetched.etag ? { etag: fetched.etag } : {}) };
}

function credentialBaseUrl(credential: ApiKeyCredential | undefined): string | undefined {
  return normalizeBaseUrl(credential?.env?.[ENV_BASE_URL]);
}

async function resolveConnection(
  ctx: Pick<AuthContext, "env">,
  credential: ApiKeyCredential | undefined,
  signal: AbortSignal,
): Promise<{ baseUrl: string; apiKey: string; source: string } | undefined> {
  const rawEnvBaseUrl = await ctx.env(ENV_BASE_URL);
  signal.throwIfAborted();
  const rawEnvApiKey = await ctx.env(ENV_API_KEY);
  signal.throwIfAborted();
  const envBaseUrl = normalizeBaseUrl(rawEnvBaseUrl);
  const envApiKey = rawEnvApiKey?.trim();
  if ((rawEnvBaseUrl !== undefined && !envBaseUrl) || (rawEnvApiKey !== undefined && !envApiKey)) return undefined;
  const baseUrl = envBaseUrl ?? credentialBaseUrl(credential);
  const apiKey = envApiKey ?? credential?.key?.trim();
  if (!baseUrl || !apiKey) return undefined;
  return {
    baseUrl,
    apiKey,
    source: envBaseUrl || envApiKey ? "environment" : "stored credential",
  };
}

function apiKeyAuth(
  onValidated: (scope: string, models: readonly GatewayModel[], etag?: string) => void,
  deps?: Parameters<typeof compileCatalogInWorker>[2],
  proxySnapshot?: PluginProxySnapshot,
): ApiKeyAuth {
  return {
    name: `${PROVIDER_NAME} connection`,
    login: async (interaction): Promise<ApiKeyCredential> => {
      const enteredBaseUrl = await interaction.prompt({
        type: "text",
        message: formatPluginOutput("Gateway base URL"),
        placeholder: DEFAULT_BASE_URL,
      });
      interaction.signal.throwIfAborted();
      const baseUrl = normalizeBaseUrl(enteredBaseUrl || DEFAULT_BASE_URL);
      if (!baseUrl) throw new Error(formatPluginOutput("Gateway base URL must be an HTTP(S) URL"));

      const apiKey = (
        await interaction.prompt({ type: "secret", message: formatPluginOutput("Gateway API key"), placeholder: "sk-..." })
      ).trim();
      interaction.signal.throwIfAborted();
      if (!apiKey) throw new Error(formatPluginOutput("Gateway API key cannot be empty"));

      interaction.notify({ type: "progress", message: formatPluginOutput("Validating connection...") });
      const fetched = await fetchCatalog(baseUrl, apiKey, interaction.signal, proxySnapshot).catch((error) => {
        interaction.signal.throwIfAborted();
        throw new Error(formatPluginOutput(errorMessage(error), [apiKey]), { cause: error });
      });
      if (!fetched) throw new Error(formatPluginOutput("Model discovery returned 304 without a local catalog"));
      try {
        const inputs = catalogInputs(deps);
        const { models, notes, warnings } = await enrichCatalog(fetched.entries, baseUrl, interaction.signal, deps, inputs);
        // A cancelled login must not publish the catalogue it fetched.
        interaction.signal.throwIfAborted();
        onValidated(catalogScope(baseUrl, apiKey, VERSION, proxySnapshot, inputs), models, fetched.etag);
        for (const note of notes) interaction.notify({ type: "info", message: formatPluginOutput(`Metadata: ${note}`, [apiKey]) });
        for (const warning of warnings) {
          interaction.notify({ type: "info", message: formatPluginOutput(`Metadata warning: ${warning}`, [apiKey]) });
        }
        interaction.notify({ type: "info", message: formatPluginOutput(`Found ${models.length} models.`) });
      } catch (error) {
        // Caller cancel is not a catalog problem: propagate, never degrade.
        interaction.signal.throwIfAborted();
        const reason = errorMessage(error);
        // Config failures must not look like an invalid API key or an unusable catalog.
        const message =
          error instanceof MetadataConfigError
            ? `Connected, but the metadata config is invalid: ${reason} API key saved; models were not updated.`
            : `Connected, but the model catalog is not usable: ${reason} API key saved; models were not updated.`;
        interaction.notify({ type: "info", message: formatPluginOutput(message, [apiKey]) });
      }
      return { type: "api_key", key: apiKey, env: { [ENV_BASE_URL]: baseUrl } };
    },
    check: async ({ ctx, credential, signal }) => {
      const connection = await resolveConnection(ctx, credential, signal);
      return connection ? { type: "api_key", source: connection.source } : undefined;
    },
    resolve: async ({ ctx, credential, signal }): Promise<AuthResult | undefined> => {
      const connection = await resolveConnection(ctx, credential, signal);
      if (!connection) return undefined;
      return {
        auth: { apiKey: connection.apiKey, baseUrl: connection.baseUrl },
        env: { [ENV_BASE_URL]: connection.baseUrl },
        source: connection.source,
      };
    },
  };
}

function fixedProxyCredentials(proxy: string) {
  const { username, password } = new URL(proxy);
  if (!username && !password) return undefined;
  const user = decodeURIComponent(username);
  const pass = decodeURIComponent(password);
  return { basicToken: Buffer.from(`${user}:${pass}`).toString("base64"), username, password, user, pass };
}

function catalogReflectsProxyCredentials(payload: unknown, proxy: string): boolean {
  const credentials = fixedProxyCredentials(proxy);
  if (!credentials) return false;
  const json = JSON.stringify(payload) ?? "";
  if (json.includes(proxy.replace(/\/$/, ""))) return true;
  for (const [, token] of json.matchAll(/\bBasic[ \t]+([A-Za-z0-9+/]+=*)/gi)) {
    if (token === credentials.basicToken) return true;
  }
  return false;
}

function fixedProxyErrorSecrets(proxy: string): string[] {
  const credentials = fixedProxyCredentials(proxy);
  return [proxy, proxy.replace(/\/$/, ""), ...Object.values(credentials ?? {})];
}

export function createOpenAIApiProvider(
  initialModels: readonly GatewayModel[] = [],
  onCatalogError?: (message: string) => void,
  getRawCheckpointExclude: () => unknown = () => undefined,
  getRawCheckpointMode: () => unknown = () => undefined,
  /** Called once per report with that report's notes (and warning-level
   *  notes) so the caller can suppress only repeats of the previous report. */
  onCatalogNotes?: (notes: readonly string[], warnings: readonly string[]) => void,
  metadataDeps?: Parameters<typeof compileCatalogInWorker>[2],
  proxySnapshot?: PluginProxySnapshot,
  footer?: RequestFooter,
  onLegacyCatalog?: () => void,
): Provider<"openai-responses"> {
  const unconditionalCatalogRefresh = process.env.OPENAI_API_EXTENSION_UNCONDITIONAL_CATALOG_REFRESH === "1";
  let models = initialModels;
  let initialModelsPublished = false;
  let warnedLegacyCatalog = false;
  let offlineRestore: AbortSignal | undefined;
  let refreshGeneration = 0;
  type SharedCatalog = (CatalogEnrichment & { etag?: string }) | null;
  type CatalogJob = {
    key: string;
    generation: number;
    controller: AbortController;
    promise: Promise<SharedCatalog>;
    metrics: FetchMetrics;
    started: number;
    waiters: number;
    timedOut?: boolean;
  };
  let catalogJob: CatalogJob | undefined;
  const shareCatalog = (
    key: string,
    warm: boolean,
    caller: AbortSignal,
    start: (signal: AbortSignal, metrics: FetchMetrics) => Promise<SharedCatalog>,
  ) => {
    let job = catalogJob?.key === key ? catalogJob : undefined;
    if (!job) {
      const controller = new AbortController();
      const generation = ++refreshGeneration;
      const timer = warm ? setTimeout(() => {
        current.timedOut = true;
        controller.abort();
      }, CONNECTION_TIMEOUT_MS) : undefined;
      const metrics = newMetrics();
      const started = Date.now();
      const promise = start(controller.signal, metrics).finally(() => {
        if (timer) clearTimeout(timer);
        if (catalogJob?.generation === generation) catalogJob = undefined;
      });
      job = catalogJob = { key, generation, controller, promise, metrics, started, waiters: 0 };
    }
    const current = job;
    current.waiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      current.waiters--;
      if (current.waiters <= 0) current.controller.abort();
    };
    const result = new Promise<SharedCatalog>((resolve, reject) => {
      if (caller.aborted) {
        release();
        reject(new DOMException("The operation was aborted", "AbortError"));
        return;
      }
      const fail = () => {
        release();
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      caller.addEventListener("abort", fail, { once: true });
      current.promise.then((value) => {
        caller.removeEventListener("abort", fail);
        release();
        if (caller.aborted) reject(new DOMException("The operation was aborted", "AbortError"));
        else resolve(value);
      }, (error: unknown) => {
        caller.removeEventListener("abort", fail);
        release();
        reject(error);
      });
    });
    return { job: current, result };
  };
  let validatedLogin:
    | { scope: string; models: readonly GatewayModel[]; checkedAt: number; etag?: string }
    | undefined;
  const api = openAIResponsesApi();
  const apiCapabilities = api as typeof api & {
    supportsBackgroundResponseReplay?: unknown;
    supportsDelegatedResponseRecovery?: unknown;
    networkRetryDelayMs?: NetworkRetryDelayMs;
  };
  const replaySupported = apiCapabilities.supportsBackgroundResponseReplay === true;
  const delegatedRecovery = apiCapabilities.supportsDelegatedResponseRecovery === true;
  const networkRetryDelay = typeof apiCapabilities.networkRetryDelayMs === "function"
    ? apiCapabilities.networkRetryDelayMs.bind(api) as NetworkRetryDelayMs
    : undefined;
  const replayOwnership = (transport: CheckpointOptions["transport"]): ResponseReplayOwnership => ({
    enabled: replaySupported && transport === "sse", requested: false,
    reason: replaySupported ? "bridge_owns_transport" : "host_unsupported",
    configuredTransport: transport ?? "auto",
  });
  const fixedProxy = proxySnapshot?.fixedProxy;
  const proxySecrets = fixedProxy === undefined ? [] : fixedProxyErrorSecrets(fixedProxy);
  const bridgeOptions = (model: GatewayModel, context: Context, options: CheckpointOptions, ancestry: ResponseAncestryState) => {
    const raw = Object.hasOwn(options, "responseCheckpointExclude") ? options.responseCheckpointExclude : getRawCheckpointExclude();
    const mode = Object.hasOwn(options, "responseCheckpointMode") ? options.responseCheckpointMode : getRawCheckpointMode();
    const policy = { ...options, responseCheckpointMode: mode };
    const endpoint = sharedCheckpointEndpoint(model);
    return { ...options, fixedProxy, proxyCa: proxySnapshot?.proxyCa, responseAncestry: ancestry, footer, networkRecoveryOwner: "plugin" as const, checkpoints: {
      enabled: checkpointsEnabled(model, policy, raw),
      shared: endpoint ? { endpoint, eligible: checkpointsEnabled(model, policy, raw, true), candidates: checkpointAncestors(context),
        permitsModel: (id: string) => checkpointsEnabled({ ...model, id }, policy, raw, true) } : undefined,
      candidate: checkpointCandidate(context),
      encodeOutput: (output: piAI.AssistantMessage) => encodeCheckpointOutput(api, model, context, output),
    } };
  };
  const payloadHook = (bridge: ResponsesWebSocketBridge, enabled: boolean, original: CheckpointOptions["onPayload"], replay: ResponseReplayOwnership) =>
    async (payload: unknown, model: GatewayModel, prepareRequest?: (payload: unknown) => Promise<Request>) => {
      if (enabled && payload && typeof payload === "object") (payload as { store?: boolean }).store = true;
      const next = await original?.(payload, model, prepareRequest);
      const body = next === undefined ? payload : next;
      replay.requested = isRecord(body) && body.background === true && body.stream === true;
      return bridge.prepare(next === undefined ? payload : next, prepareRequest);
    };
  const providerEventHook = (bridge: ResponsesWebSocketBridge, options: CheckpointOptions & {
    onProviderStreamEvent?: (event: unknown, model: GatewayModel) => void | Promise<void>;
  }) => async (event: unknown, model: GatewayModel) => {
    // Snapshot terminal evidence before a caller hook can change the event.
    bridge.observeProviderEvent(event);
    await options.onProviderStreamEvent?.(event, model);
  };
  const responsesStream = (method: "stream" | "streamSimple", model: GatewayModel, context: Context,
    suppliedOptions: Parameters<Provider<"openai-responses">["stream"]>[2]) => {
    const blocked = blockedGatewayStream(model, proxySnapshot);
    if (blocked) return blocked;
    const options = { ...suppliedOptions, transport: suppliedOptions?.transport ?? "auto" };
    const ancestry = responseAncestry(context);
    const filteredContext = { ...context, messages: dropEmptyMessages(context.messages) };
    const requestContext = normalizeContext?.(filteredContext) ?? filteredContext;
    const budget = createNetworkRecoveryBudget(options.signal, networkRetryDelay);
    const startAttempt = (): NetworkRecoveryAttempt => {
      // The bridge owns transport and ancestry, including explicit SSE without opening WS.
      const owned = bridgeOptions(model, context, options, ancestry);
      const replay = replayOwnership(owned.transport);
      const bridge = createResponsesWebSocketBridge(model, { ...owned, foregroundReplay: replay,
        beforeNetworkRetry: (signal) => budget.beforeRetry(signal),
        ...(!replaySupported && owned.transport === "sse" ? { localReplay: replay } : {}) });
      let latestReplay: { failure?: BridgeNetworkFailure } | undefined;
      const fetchWithRecoveryOwnership = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const replayGet = isBackgroundReplayGet(input, init);
        if (replayGet && replaySupported && !delegatedRecovery) {
          // Legacy Pi reattaches inside its own helper without a callback. The GET still
          // passes through this fetch, so charge the same budget before it is sent.
          if (!await budget.beforeRetry(options.signal)) {
            throw new Error("Background response replay exhausted the plugin network recovery budget");
          }
        }
        // A newer GET supersedes the POST and any earlier GET, including late read failures.
        const operation: { failure?: BridgeNetworkFailure } = {};
        if (replayGet) latestReplay = operation;
        try {
          const response = await bridge.fetch(input, init);
          return replayGet
            ? observeSseNetworkResponse(response, (error) => {
              if (isTransientNetworkError(error)) {
                operation.failure ??= { error, transport: "sse", sendStarted: true, phase: "stream" };
              }
            })
            : response;
        } catch (error) {
          if (replayGet && isTransientNetworkError(error)) {
            operation.failure ??= { error, transport: "sse", sendStarted: true, phase: "before_response" };
          }
          throw error;
        }
      };
      const sdkOptions = { ...options, responseReplay: replay.enabled, transport: "sse" as const, fetch: fetchWithRecoveryOwnership,
        maxRetries: 0,
        responsesRecoveryOwner: "plugin",
        ...(delegatedRecovery ? {
          responsesRecoveryBeforeRetry: (signal?: AbortSignal) => budget.beforeRetry(signal ?? options.signal),
        } : {}),
        onTransport: undefined, onRequestPhase: undefined,
        onPayload: payloadHook(bridge, owned.checkpoints.enabled, options.onPayload, replay),
        onProviderStreamEvent: providerEventHook(bridge, options) };
      const source = method === "stream"
        ? api.stream(model, requestContext, sdkOptions)
        : api.streamSimple(model, requestContext, sdkOptions);
      return {
        stream: wrapResponsesWebSocketStream(source, bridge, replay),
        getNetworkFailure: () => latestReplay ? latestReplay.failure : bridge.getNetworkFailure(),
        referenceRepairAttempted: () => bridge.referenceRepairAttempted(),
      };
    };
    return redactAssistantStream(
      wrapNetworkRecoveryStream(startAttempt, budget, options.signal),
      ...proxySecrets, options.apiKey,
    );
  };
  const provider: Provider<"openai-responses"> = {
    id: PROVIDER,
    name: PROVIDER_NAME,
    auth: {
      apiKey: apiKeyAuth((scope, validatedModels, etag) => {
        validatedLogin = { scope, models: validatedModels, checkedAt: Date.now(), etag };
      }, metadataDeps, proxySnapshot),
    },
    getModels: () => models,
    refreshModels: async (context: RefreshModelsContext) => {
      let restored: readonly GatewayModel[] | undefined;
      let scopedRestore = false;
      // Pi's offline phase runs before auth resolution, with only the stored credential.
      const credential = context.credential?.type === "api_key" ? context.credential : undefined;
      const connection = context.allowNetwork ? undefined : await resolveConnection(
        { env: async (name) => process.env[name] }, credential, context.signal,
      );
      const baseUrl = context.allowNetwork ? credentialBaseUrl(credential) : connection?.baseUrl;
      const apiKey = context.allowNetwork ? credential?.key : connection?.apiKey;
      let inputs: ReturnType<typeof catalogInputs> | undefined;
      try {
        if (baseUrl && apiKey) inputs = catalogInputs(metadataDeps);
      } catch (error) {
        validatedLogin = undefined;
        catalogStatus.delete(provider);
        await context.publish({ update: () => { models = []; } });
        throw error;
      }
      const scope = baseUrl && apiKey && inputs ? catalogScope(baseUrl, apiKey, VERSION, proxySnapshot, inputs) : undefined;
      const stillCurrent = () => baseUrl && apiKey && scope === currentCatalogScope(baseUrl, apiKey, metadataDeps, proxySnapshot);
      const requireCurrent = () => {
        if (stillCurrent()) return;
        models = [];
        catalogStatus.delete(provider);
        throw new Error("Local model metadata changed during refresh");
      };
      const publishCatalog = async (persist: ModelsStoreEntry, update: () => void) => {
        const generation = refreshGeneration;
        const published = await context.publish({ persist, update: () => {
          if (generation !== refreshGeneration || context.signal.aborted) return;
          // Pi has already written this scoped entry. A rollback could overwrite another registry's newer result.
          requireCurrent();
          update();
        } });
        return published !== false && generation === refreshGeneration && !context.signal.aborted;
      };
      if (validatedLogin?.scope !== scope) validatedLogin = undefined;
      if (validatedLogin) {
        const validated = validatedLogin;
        const record = catalogRecord(validated.models, validated.checkedAt, validated.scope, validated.etag);
        if (!(await publishCatalog(record, () => {
          models = validated.models;
          if (!context.allowNetwork) offlineRestore = context.signal;
          validatedLogin = undefined;
        }))) return;
      } else if (initialModels.length > 0 && !initialModelsPublished) {
        if (!(await context.publish({
          persist: { models: initialModels, checkedAt: Date.now() },
          update: () => {
            models = initialModels;
            initialModelsPublished = true;
          },
        }))) return;
      } else if (initialModels.length === 0) {
        const stored = context.stored as (ModelsStoreEntry & { scope?: string }) | undefined;
        if (!proxySnapshot?.error && scope && stored?.scope === scope && Array.isArray(stored.models) &&
            stored.models.every((model): model is GatewayModel => model?.provider === PROVIDER && model.api === "openai-responses")) {
          restored = stored.models;
          scopedRestore = true;
        } else if (models.length) {
          if (!(await context.publish({ update: () => { models = []; } }))) return;
        }
        if (restored) {
          if (!(await context.publish({ update: () => { requireCurrent(); models = restored!; } }))) return;
          if (scope && catalogStatus.get(provider)?.scope !== scope) {
            catalogStatus.set(provider, { ...newMetrics(), source: "snapshot", stage: "offline", scope,
              outcome: "cached", checkedAt: stored?.checkedAt, count: restored.length, etag: Boolean(stored?.etag), totalMs: null });
          }
        } else {
          catalogStatus.delete(provider);
        }
        if (!context.allowNetwork) {
          offlineRestore = restored ? context.signal : undefined;
          // Pi can resolve an explicit model before it allows a network refresh.
          if (!warnedLegacyCatalog && !context.signal.aborted && !proxySnapshot?.error && scope &&
              stored?.scope === undefined && Array.isArray(stored?.models) && stored.models.length > 0) {
            warnedLegacyCatalog = true;
            onLegacyCatalog?.();
          }
          if (catalogJob && (!scope || !catalogJob.key.startsWith(`${scope}\0`))) {
            refreshGeneration++;
            catalogJob.controller.abort();
            catalogJob = undefined;
          }
        }
      }
      if (!context.allowNetwork || context.signal.aborted || !baseUrl || !apiKey || !scope || !inputs) return;
      if (scopedRestore) requireCurrent();
      const validator = scopedRestore && !unconditionalCatalogRefresh ? context.stored?.etag : undefined;
      const { job: shared, result } = shareCatalog(`${scope}\0${validator ?? ""}\0${scopedRestore ? "warm" : "cold"}`, scopedRestore, context.signal, (signal, metrics) =>
        fetchEnrichedCatalog(baseUrl, apiKey, signal, metadataDeps, proxySnapshot, validator, metrics, inputs, !scopedRestore));
      const validation = result.then(async (loaded) => {
        if (context.signal.aborted || shared.generation !== refreshGeneration) return;
        const refreshed = loaded?.models ?? restored;
        if (!refreshed) throw new Error("Model discovery returned 304 without a local catalog");
        const notes = loaded?.notes ?? [];
        const warnings = loaded?.warnings ?? [];
        const etag = loaded === null ? validator : loaded.etag;
        // Report only after the publish is accepted: an aborted or superseded
        // refresh must not surface notes for a catalog that never went live.
        shared.metrics.stage = "publish";
        requireCurrent();
        const checkedAt = Date.now();
        const record = catalogRecord(refreshed, checkedAt, scope, etag);
        if (!(await publishCatalog(record, () => { models = refreshed; }))) return;
        if (shared.generation !== refreshGeneration || context.signal.aborted) return;
        catalogStatus.set(provider, {
          ...shared.metrics, scope, stage: "complete", source: loaded === null ? "snapshot" : "network",
          outcome: loaded === null ? "304" : "200", at: shared.started, checkedAt, count: refreshed.length,
          etag: Boolean(etag), totalMs: Date.now() - shared.started,
        });
        try {
          onCatalogNotes?.(notes, warnings);
        } catch {
          /* reporter must not mask the refresh */
        }
      }).catch(async (error: unknown) => {
        if (shared.generation !== refreshGeneration) return;
        const denied = !context.signal.aborted && isCatalogDenial(error);
        const configError = error instanceof MetadataConfigError;
        // shareCatalog rejects a cancelled waiter with AbortError even for caller deadlines.
        const callerAborted = context.signal.aborted && isAbortError(error);
        const timedOut = shared.timedOut || (callerAborted && context.signal.reason?.name === "TimeoutError");
        const cancelled = callerAborted && !timedOut;
        const fallback = !denied && scopedRestore && stillCurrent();
        if (!denied && scopedRestore && !fallback) models = [];
        catalogStatus.set(provider, {
          ...shared.metrics, scope, at: shared.started, totalMs: Date.now() - shared.started,
          outcome: fallback ? "cached" : "unavailable", source: fallback ? "snapshot" : "none",
          checkedAt: fallback ? context.stored?.checkedAt : undefined, count: fallback ? models.length : 0,
          etag: fallback && Boolean(context.stored?.etag), configError: configError ? "invalid local metadata" : undefined,
          cancelled,
          failure: configError || cancelled ? undefined : timedOut ? "timeout" : catalogFailure(error),
        });
        if (denied) {
          models = [];
          try {
            await context.publish({ persist: null, update: () => { models = []; } });
          } catch {
            /* deletion must not hide the denial */
          }
        }
        if (!isAbortError(error, context.signal)) {
          try {
            const reason = errorMessage(error).split(apiKey).join("[REDACTED]");
            onCatalogError?.(reason.match(/^Model discovery failed: HTTP \d{3}\b/)?.[0] ?? reason);
          } catch {
            /* reporter must not mask the catalog error */
          }
        }
        throw error;
      });
      // Pi already exposed the snapshot during the offline phase of this refresh.
      // Only a one-phase warm listing needs to return before validation completes.
      if (scopedRestore && !context.force && offlineRestore !== context.signal) {
        void validation.catch(() => {});
        return;
      }
      await validation;
    },
    stream: (model, context, options) => responsesStream("stream", model, context, options),
    streamSimple: (model, context, options) => responsesStream("streamSimple", model, context, options),
  };
  return provider;
}

export default async function (pi: ExtensionAPI, dependencies: {
  metadataCommands?: MetadataCommandOptions;
  metadataCompile?: Parameters<typeof compileCatalogInWorker>[2];
} = {}): Promise<void> {
  const proxySnapshot = await readPluginProxySnapshot();
  const packageCommands = createMetadataCommands(dependencies.metadataCommands);
  pi.on("context", (event, ctx) => {
    const messages = adoptResponseAncestry(event.messages, ctx.sessionManager);
    return messages ? { messages } : undefined;
  });
  // Catalog diagnostics are transient: with a UI context they go through the
  // native notify channel; without UI/context they are written to stderr only.
  // Nothing is appended to the session, and stdout stays protocol-clean.
  let sessionContext: ExtensionContext | undefined;
  let activeFooter: ((status?: string) => void) | undefined;
  const footer: RequestFooter = (sessionId, hostOwnsDisplay) => {
    const ctx = sessionContext;
    if (!ctx?.hasUI || !sessionId || ctx.sessionManager.getSessionId() !== sessionId) return;
    if (hostOwnsDisplay) {
      activeFooter?.();
      return;
    }
    const update = (status?: string) => {
      // Late events from a superseded request must not replace or clear its successor.
      if (activeFooter !== update) return;
      if (status === undefined) activeFooter = undefined;
      try { ctx.ui.setStatus(PROVIDER, status); } catch { /* UI teardown must not interrupt inference. */ }
    };
    activeFooter = update;
    return update;
  };
  const emitDiagnostic = (severity: "info" | "warning" | "error", message: string) => {
    notifyPlugin(sessionContext, message, severity);
  };
  const reportCatalogError = (message: string) => emitDiagnostic("error", message);
  // Suppress only notes identical to the immediately previous report — login
  // validation, refreshes and the metadata commands can compile the same
  // catalog back to back. When a note drops out of a report it may resurface,
  // and an empty report clears the dedupe state.
  const noteDedupe = makeConsecutiveNoteDedupe();
  const reportCatalogNotes = (notes: readonly string[], warnings: readonly string[] = []) => {
    for (const note of noteDedupe(notes)) {
      emitDiagnostic("info", `metadata note: ${note}`);
    }
    for (const warning of warnings) emitDiagnostic("warning", `metadata warning: ${warning}`);
    packageCommands.backgroundCheck();
  };
  const getTransport = (ctx: { cwd: string; isProjectTrusted(): boolean }) => {
    try {
      return SettingsManager.create(ctx.cwd, getAgentDir(), {
        projectTrusted: ctx.isProjectTrusted(),
      }).getTransport();
    } catch {
      return "auto";
    }
  };

  pi.registerCommand("provider-info", {
    description: "Show OpenAI API Extension connection status",
    handler: async (_args, ctx) => {
      const lines = [
        "OpenAI API Extension:",
        `Plugin version: ${PLUGIN_VERSION}`,
        `Pi version: ${VERSION}`,
      ];
      let auth;
      try {
        auth = await ctx.modelRegistry.getProviderAuth(PROVIDER);
      } catch {
        notifyPlugin(ctx, [...lines, "Could not read authentication status."].join("\n"), "error");
        return;
      }
      const transport = getTransport(ctx);
      const baseUrl = normalizeBaseUrl(auth?.auth.baseUrl);
      const apiKey = auth?.auth.apiKey?.trim();
      const sessionId = ctx.sessionManager.getSessionId();
      const actualTransport = baseUrl
        ? getActualResponsesTransport(baseUrl, sessionId) ?? "not connected yet"
        : "not connected yet";
      lines.push(
        `Transport: ${actualTransport}`,
        `Configured transport: ${transport}`,
        `Server: ${baseUrl ?? "not configured"}`,
        ...(baseUrl ? formatRecoveryDiagnostics(baseUrl, sessionId) : []),
      );
      if (proxySnapshot.fixedProxy) {
        const { protocol, host } = new URL(proxySnapshot.fixedProxy);
        lines.push(`Proxy: ${protocol}//${host}${proxySnapshot.proxyCa ? " (custom CA)" : ""}`);
      }
      if (!baseUrl || !apiKey) {
        notifyPlugin(ctx, [
          ...lines,
          "Connection: ✗ not configured",
          "Models: 0",
        ].join("\n"), "warning");
        return;
      }

      if (proxySnapshot.error) {
        notifyPlugin(ctx, [
          ...lines,
          "Connection: ✗ failed",
          `Reason: ${proxySnapshot.error.split(apiKey).join("[REDACTED]")}`,
          "Catalog: unavailable",
          "Models: 0",
        ].join("\n"), "error", [apiKey]);
        return;
      }
      const scope = currentCatalogScope(baseUrl, apiKey, dependencies.metadataCompile, proxySnapshot);
      const status = scope ? readCatalogStatus(provider, scope) : { outcome: "unavailable" as const };
      const configError = "configError" in status ? status.configError : undefined;
      const failure = "failure" in status ? status.failure : undefined;
      const connected = Boolean(configError) || status.outcome === "200" || status.outcome === "304";
      const connection = connected ? "Last validation — Connection: ✓ connected; API key valid (not a live probe)"
        : failure ? "Connection: ✗ failed"
        : "cancelled" in status && status.cancelled ? "Connection: not verified (catalog refresh cancelled)"
        : "stage" in status && status.stage === "offline" ? "Connection: not checked (offline snapshot)"
        : "Connection: catalog status unavailable";
      notifyPlugin(ctx, [
        ...lines,
        connection,
        ...formatCatalogStatus(status),
        ...(failure && !configError ? [`Reason: ${failure}`] : []),
      ].join("\n"), configError ? "warning" : failure && !connected ? "error" : "info", [apiKey]);
    },
  });
  // No startup catalog prefetch: Pi restores the persisted catalog offline
  // after registration and refreshes it in the background once the UI is up.
  // Without a CLI cache, discovery needs pi --refresh --list-models;
  // interactive mode discovers models through Pi's own background refresh.
  pi.registerCommand("provider-metadata", {
    description: "Export compiled metadata, or check/update its data packages",
    getArgumentCompletions: (prefix) => {
      const actions = ["check", "update"].filter((action) => action.startsWith(prefix.trimStart()));
      return actions.length > 0 ? actions.map((action) => ({ value: action, label: action })) : null;
    },
    handler: async (args, ctx) => {
      if (await packageCommands.handle(args, ctx)) return;
      const auth = await ctx.modelRegistry.getProviderAuth(PROVIDER);
      const baseUrl = normalizeBaseUrl(auth?.auth.baseUrl);
      const apiKey = auth?.auth.apiKey?.trim();
      if (!baseUrl || !apiKey) {
        notifyPlugin(ctx, "OpenAI API Extension: not configured", "warning");
        return;
      }
      let text: string;
      let failed = false;
      try {
        const fetched = await fetchCatalog(baseUrl, apiKey, AbortSignal.timeout(CONNECTION_TIMEOUT_MS), proxySnapshot);
        if (!fetched) throw new Error("Model discovery returned 304 without a local catalog");
        const entries = fetched.entries;
        const config = parsePluginMetadataConfig(readPluginConfig(), { recordSources: PI_RECORD_SOURCES });
        const publicIds = entries.flatMap((entry) => {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
          const row = entry as UpstreamModel;
          const id = entryIdentity(row)?.id;
          return id && isConversationalTextModel(row) ? [id] : [];
        });
        const selection = selectModels(config, publicIds);
        const compiled = (await compileCatalogInWorker(config, selection.kept, dependencies.metadataCompile)).catalog;
        // Minimal read-only upstream context for the view: the same fetch's
        // kept rows normalized through the capability whitelist — never raw
        // rows, hidden models or credentials.
        const kept = new Set(selection.kept);
        const upstreamFields: Record<string, MetadataFields> = {};
        for (const entry of entries) {
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
          const row = entry as UpstreamModel;
          const id = entryIdentity(row)?.id;
          if (id && kept.has(id) && isConversationalTextModel(row)) upstreamFields[id] = normalizeFields(row as Readonly<Record<string, unknown>>);
        }
        text = renderCompiledCatalog(compiled, upstreamFields, config.includeModels ? selection : undefined);
      } catch (error) {
        failed = true;
        // A config error still produces a diagnostics file the user can page.
        const reason = errorMessage(error).split(apiKey).join("[REDACTED]");
        text = `${formatPluginOutput(`provider-metadata: ${reason}`, [apiKey])}\n`;
      }
      const file = writeMetadataTempFile(text);
      notifyPlugin(ctx, file, failed ? "warning" : "info");
    },
  });
  let settingsContext: { cwd: string; isProjectTrusted(): boolean } | undefined;
  pi.on("session_start", async (_event, ctx) => {
    settingsContext = ctx;
    // Latest interactive context wins; a stale reference is dropped on shutdown.
    sessionContext = ctx;
    packageCommands.setSession(ctx);
  });
  pi.on("session_shutdown", async () => {
    activeFooter?.();
    sessionContext = undefined;
    await packageCommands.shutdown();
  });
  const provider = createOpenAIApiProvider([], reportCatalogError, () => {
    try {
      const settings = SettingsManager.create(settingsContext?.cwd ?? process.cwd(), getAgentDir(), {
        projectTrusted: settingsContext?.isProjectTrusted() ?? false,
      });
      // Raw public snapshots work on stock too; never read/materialize native defaults.
      const global = settings.getGlobalSettings() as Record<string, unknown>;
      const project = settings.getProjectSettings() as Record<string, unknown>;
      return Object.hasOwn(project, "responseCheckpointExclude") ? project.responseCheckpointExclude : global.responseCheckpointExclude;
    } catch {
      return ["*"]; // Unreadable policy must not enable storage.
    }
  }, () => {
    try {
      const settings = SettingsManager.create(settingsContext?.cwd ?? process.cwd(), getAgentDir(), {
        projectTrusted: settingsContext?.isProjectTrusted() ?? false,
      });
      const global = settings.getGlobalSettings() as Record<string, unknown>;
      const project = settings.getProjectSettings() as Record<string, unknown>;
      return Object.hasOwn(project, "responseCheckpointMode") ? project.responseCheckpointMode : global.responseCheckpointMode;
    } catch {
      return "declared"; // Unreadable mode must not widen eligibility.
    }
  }, reportCatalogNotes, dependencies.metadataCompile, proxySnapshot, footer, () => {
    emitDiagnostic("warning", `${PROVIDER}: The old model cache has no account or gateway scope. Refresh the model list in /model or run pi --refresh --list-models before selecting a model.`);
  });
  pi.registerProvider(provider);
}
