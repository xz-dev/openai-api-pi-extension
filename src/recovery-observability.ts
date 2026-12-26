import type { SharedCheckpointMissReason } from "./shared-checkpoints.ts";

const MAX_RECOVERY_EVENTS = 8;
const MAX_GATEWAY_STATES = 64;
const OPERATION_PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type RetentionSource = "http" | "websocket";
export type RetentionOffer = "offered" | "disabled" | "untrusted endpoint" | "strict WS" | "store:false" | "background" | "not streaming" | "unsupported caller";
type OfferObservation = { source: RetentionSource; decision: RetentionOffer };
export type HeaderFieldState = "absent" | "valid" | "malformed" | "duplicate";

export type RetentionObservation = {
  source: RetentionSource;
  status: number;
  observedAt: number;
  /** Coarse display state: unknown is represented by the absence of an observation. */
  state: "absent" | "malformed" | "unconfirmed" | "observed" | "negotiated";
  retention: HeaderFieldState;
  operation: HeaderFieldState;
  graceSeconds?: 300;
  /** Shape-only proof detail, never the opaque proof or a hash of it. */
  operationDetail?: string;
};

export type RecoveryEvent = {
  label: "SSE/recovery" | "WS/recovery";
  transport: "sse" | "websocket";
  kind: "background-get" | "foreground-get" | "websocket-resume";
  observedAt: number;
  attempt?: number;
  cursor?: number;
  error?: string;
  rejectedStatus?: number;
  outcome?: "completed" | "failed" | "cancelled" | "interrupted" | "rejected";
  fallback?: "websocket→sse";
  originTransport?: "sse" | "websocket";
};

type HistorySelection = {
  label: "SSE/full" | "SSE/continuation" | "WS/full" | "WS/continuation";
  distance?: number;
  checked: number;
  matched?: number;
  remaining?: number;
  fullBytes?: number;
  sentBytes?: number;
  reason: SharedCheckpointMissReason | "matched" | "policy" | "caller parent" | "cooldown" | "repair" | "unverified";
};

export function observeHistorySelection(baseUrl: string, sessionId: string | undefined, selection: HistorySelection): void {
  stateFor(baseUrl, sessionId).history = selection;
}

type GatewayRecoveryState = {
  history?: HistorySelection;
  lastOffer?: OfferObservation;
  retention: Partial<Record<RetentionSource, RetentionObservation>>;
  recoveryEvents: RecoveryEvent[];
  recoveryCount: number;
};

export type GatewayRecoveryDiagnostics = {
  history?: HistorySelection;
  lastOffer?: OfferObservation;
  retention: Partial<Record<RetentionSource, RetentionObservation>>;
  recoveryEvents: readonly RecoveryEvent[];
  recoveryCount: number;
};

const diagnostics = new Map<string, GatewayRecoveryState>();

function key(baseUrl: string, sessionId?: string): string {
  return `${baseUrl}\0${sessionId ?? ""}`;
}

function stateFor(baseUrl: string, sessionId?: string): GatewayRecoveryState {
  const id = key(baseUrl, sessionId);
  let state = diagnostics.get(id);
  if (state) {
    // Refresh insertion order for simple bounded LRU eviction.
    diagnostics.delete(id);
    diagnostics.set(id, state);
    return state;
  }
  state = { retention: {}, recoveryEvents: [], recoveryCount: 0 };
  diagnostics.set(id, state);
  if (diagnostics.size > MAX_GATEWAY_STATES) diagnostics.delete(diagnostics.keys().next().value!);
  return state;
}

const SAFE_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "AbortError",
  "TimeoutError",
  "APIError",
  "APIConnectionError",
  "OpenAIError",
  "WebSocketError",
  "ResponsesNetworkEofError",
  "ResponsesWebSocketCloseError",
  "ResponsesWebSocketTransportError",
]);
const SAFE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_DESTROYED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/** Structured transport evidence only: allowlisted constructor names, network codes and numeric statuses. */
export function sanitizeRecoveryDiagnostic(error: unknown): string {
  let fallbackName: string | undefined;
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    const record = current as { name?: unknown; code?: unknown; status?: unknown; cause?: unknown };
    const name = typeof record.name === "string" && SAFE_ERROR_NAMES.has(record.name) ? record.name : undefined;
    fallbackName ??= name;
    const parts: string[] = [];
    if (typeof record.code === "string" && SAFE_ERROR_CODES.has(record.code)) parts.push(`code=${record.code}`);
    else if (typeof record.code === "number" && Number.isInteger(record.code) && record.code >= 1000 && record.code <= 4999) {
      parts.push(`close=${record.code}`);
    }
    if (typeof record.status === "number" && Number.isInteger(record.status) && record.status >= 100 && record.status <= 599) {
      parts.push(`status=${record.status}`);
    }
    if (parts.length > 0) return [name ?? fallbackName, ...parts].filter(Boolean).join(" ");
    const cause = record.cause;
    if (!cause || cause === current) break;
    current = cause;
  }
  return fallbackName ?? "unknown transport error";
}

function singleField(value: string | readonly string[] | null | undefined): { state: HeaderFieldState; value?: string } {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  if (raw.length === 0) return { state: "absent" };
  if (raw.length !== 1) return { state: "duplicate" };
  // Fetch/undici may combine duplicate fields with commas. Neither field grammar contains one.
  if (raw[0]!.includes(",")) return { state: "duplicate" };
  return { state: "valid", value: raw[0]! };
}

function retentionField(value: string | readonly string[] | null | undefined): {
  state: HeaderFieldState;
  graceSeconds?: 300;
} {
  const field = singleField(value);
  if (field.state !== "valid") return { state: field.state };
  const parts = field.value!.split(";").map((part) => part.trim());
  if (parts.length !== 2 || parts[0] !== "v1" || !/^grace\s*=\s*300$/.test(parts[1]!)) return { state: "malformed" };
  return { state: "valid", graceSeconds: 300 };
}

function operationField(value: string | readonly string[] | null | undefined): {
  state: HeaderFieldState;
  detail?: string;
} {
  const field = singleField(value);
  if (field.state !== "valid") return { state: field.state };
  if (OPERATION_PROOF_PATTERN.test(field.value!)) return { state: "valid" };
  // Shape only: length and character class, never characters from the proof itself.
  const detail = `length=${field.value!.length}${/^[A-Za-z0-9_-]+$/.test(field.value!) ? " base64url" : " non-base64url"}`;
  return { state: "malformed", detail };
}

export function observeRetentionOffer(baseUrl: string, sessionId: string | undefined, source: RetentionSource, decision: RetentionOffer): void {
  const current = stateFor(baseUrl, sessionId);
  current.lastOffer = { source, decision };
  delete current.retention[source];
}

/** Only return a proof to the requesting invocation, never to the diagnostics state. */
export function observeResponsesRetentionHandshake(
  baseUrl: string,
  sessionId: string | undefined,
  source: RetentionSource,
  status: number,
  retentionHeader: string | readonly string[] | null | undefined,
  operationHeader: string | readonly string[] | null | undefined,
  offered = false,
): string | undefined {
  if ((source === "http" && status !== 200) || (source === "websocket" && status !== 101)) return;
  const retention = retentionField(retentionHeader);
  const operation = operationField(operationHeader);
  let state: RetentionObservation["state"];
  if (retention.state === "absent" && operation.state === "absent") state = "absent";
  else if (retention.state === "malformed") state = "malformed";
  else if (retention.state === "valid" && operation.state === "valid") state = offered ? "negotiated" : "observed";
  else state = "unconfirmed";
  const current = stateFor(baseUrl, sessionId);
  current.retention[source] = {
    source,
    status,
    observedAt: Date.now(),
    state,
    retention: retention.state,
    operation: operation.state,
    ...(retention.graceSeconds !== undefined ? { graceSeconds: retention.graceSeconds } : {}),
    ...(operation.detail !== undefined ? { operationDetail: operation.detail } : {}),
  };
  if (state === "negotiated") return singleField(operationHeader).value;
}

export function observeRecoveryEvent(
  baseUrl: string,
  sessionId: string | undefined,
  event: Omit<RecoveryEvent, "observedAt" | "error"> & { error?: unknown },
): RecoveryEvent {
  const state = stateFor(baseUrl, sessionId);
  const { error, rejectedStatus, ...details } = event;
  const recorded: RecoveryEvent = {
    ...details,
    ...(error === undefined ? {} : { error: sanitizeRecoveryDiagnostic(error) }),
    ...(typeof rejectedStatus === "number" && Number.isInteger(rejectedStatus) && rejectedStatus >= 100 && rejectedStatus <= 599 ? { rejectedStatus } : {}),
    observedAt: Date.now(),
  };
  state.recoveryEvents.unshift(recorded);
  if (state.recoveryEvents.length > MAX_RECOVERY_EVENTS) state.recoveryEvents.length = MAX_RECOVERY_EVENTS;
  state.recoveryCount++;
  return recorded;
}

// The attempt number is local to an invocation, not unique in a session.
export function observeRecoveryRejection(event: RecoveryEvent | undefined, status: number): void {
  if (!event || !Number.isInteger(status) || status < 100 || status > 599) return;
  event.rejectedStatus = status;
  event.outcome = "rejected";
}

export function getRecoveryDiagnostics(baseUrl: string, sessionId?: string): GatewayRecoveryDiagnostics | undefined {
  const state = diagnostics.get(key(baseUrl, sessionId));
  if (!state) return undefined;
  return {
    ...(state.history ? { history: { ...state.history } } : {}),
    lastOffer: state.lastOffer && { ...state.lastOffer },
    retention: { ...state.retention },
    recoveryEvents: state.recoveryEvents.map((event) => ({ ...event })),
    recoveryCount: state.recoveryCount,
  };
}

/** Session-scoped reset used with the existing socket/cooldown lifecycle. */
export function resetRecoveryDiagnostics(sessionId?: string): void {
  if (!sessionId) {
    diagnostics.clear();
    return;
  }
  for (const id of diagnostics.keys()) if (id.endsWith(`\0${sessionId}`)) diagnostics.delete(id);
}

function time(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function fieldState(name: string, state: HeaderFieldState | undefined, detail?: string): string {
  return `${name}=${state ?? "unknown"}${detail ? ` (${detail})` : ""}`;
}

function formatRetention(observation: RetentionObservation | undefined): string {
  if (!observation) return "unknown (no initial-create HTTP 200 or WS 101 observed)";
  const where = `${observation.source === "http" ? "HTTP" : "WS"} ${observation.status}`;
  const at = time(observation.observedAt);
  if (observation.state === "absent") return `unconfirmed: retention=absent, operation proof=absent (${where}, ${at})`;
  if (observation.state === "malformed") {
    return `malformed retention (not exactly v1; grace=300, ${where}, ${at})`;
  }
  if (observation.state === "unconfirmed") {
    return `unconfirmed: ${fieldState("retention", observation.retention)}, `
      + `${fieldState("operation proof", observation.operation, observation.operationDetail)} (${where}, ${at})`;
  }
  if (observation.state === "negotiated") return `negotiated v1 grace=300s (${where}, ${at})`;
  return `observed v1 grace=${observation.graceSeconds}s with one shape-valid operation proof; `
    + `not negotiated by this plugin and not proof of replay health (${where}, ${at})`;
}

function formatEvent(event: RecoveryEvent): string {
  const fields: string[] = [event.label, event.kind];
  if (event.attempt !== undefined) fields.push(`attempt=${event.attempt}`);
  if (event.cursor !== undefined) fields.push(`cursor=${event.cursor}`);
  if (event.outcome) fields.push(`outcome=${event.outcome}`);
  if (event.originTransport) fields.push(`origin=${event.originTransport}`);
  if (event.fallback) fields.push(`fallback=${event.fallback}`);
  if (event.error) fields.push(`error=${JSON.stringify(event.error)}`);
  if (event.rejectedStatus !== undefined) fields.push(`rejectedStatus=${event.rejectedStatus}`);
  fields.push(`at=${time(event.observedAt)}`);
  return fields.join(" ");
}

/** Technical lines for /provider-info; no credential material, response IDs or operation proofs. */
export function formatRecoveryDiagnostics(baseUrl: string, sessionId?: string): string[] {
  const current = getRecoveryDiagnostics(baseUrl, sessionId);
  const lines = [
    `Retention handshake HTTP: ${formatRetention(current?.retention.http)}`,
    `Retention handshake WS 101: ${formatRetention(current?.retention.websocket)}`,
  ];
  const history = current?.history;
  if (history) {
    lines.push(`History: ${history.label} ${history.reason}; distance=${history.distance ?? "unknown"} checked=${history.checked} `
      + `matched=${history.matched ?? "unknown"} remaining=${history.remaining ?? "unknown"} `
      + `input bytes: full=${history.fullBytes ?? "unknown"} sent=${history.sentBytes ?? "unknown"}`);
  }
  const offer = current?.lastOffer;
  if (offer) {
    const state = current.retention[offer.source]?.state;
    const result = offer.decision !== "offered" ? `not offered (${offer.decision})`
      : state === "negotiated" ? "offered and confirmed" : "offered, not confirmed";
    lines.push(`Retention request (${offer.source}): ${result}`);
  }
  if (!current || current.recoveryEvents.length === 0) {
    lines.push("Actual same-response recovery: none observed");
  } else {
    lines.push(`Actual same-response recovery: ${current.recoveryCount} event${current.recoveryCount === 1 ? "" : "s"} observed`);
    for (const event of current.recoveryEvents.slice(0, 3)) lines.push(`Recovery event: ${formatEvent(event)}`);
  }
  lines.push("Foreground replay: same invocation only; cross-call recovery unavailable without verified retry ownership");
  return lines;
}
