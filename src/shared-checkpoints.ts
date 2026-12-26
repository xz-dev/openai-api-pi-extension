/**
 * Shared completed-history checkpoint kernel (v2).
 *
 * v2 differs from v1 in two ways: per-turn generation settings are not part of
 * the compatibility hash, and prefix validation uses an ordered hash chain so a
 * multi-candidate miss does not re-encode every prefix for every candidate.
 * The kernel remains adapter-neutral and stores only hashes, counts and times.
 */

import {
	canonicalJson,
	hashCanonical,
	sha256Hex,
	type CaptureCheckpointParams,
	type CheckpointCandidate,
	type CheckpointPlan,
} from "./response-checkpoints.ts";

export const SHARED_RESPONSE_CHECKPOINT_VERSION = 2;

export interface SharedResponseCheckpoint {
	version: 2;
	/** SHA-256 hex of the effective origin/protocol/account/adapter identity. */
	scopeHash: string;
	/** SHA-256 hex of the compatibility envelope; designated per-turn settings are excluded. */
	requestHash: string;
	/** Ordered hash-chain commitment to [responseId, exact encoded input prefix]. */
	prefixHash: string;
	/** Length of the complete encoded prefix (full request input + encoded response items). */
	inputCount: number;
	/** Local Unix milliseconds when the completed capture happened. */
	createdAt: number;
	/** Known service/receipt expiry in Unix milliseconds; not an invented universal TTL. */
	expiresAt?: number;
}

export const SHARED_CHECKPOINT_MISS_REASONS = [
	"caller_parent",
	"invalid_input",
	"no_candidates",
	"unsupported_checkpoint",
	"scope_mismatch",
	"expired",
	"empty_suffix",
	"request_mismatch",
	"prefix_mismatch",
	"unsafe_suffix",
] as const;
export type SharedCheckpointMissReason = (typeof SHARED_CHECKPOINT_MISS_REASONS)[number];

export interface SharedCheckpointPlanResult {
	plan?: CheckpointPlan;
	/** Candidates inspected until the first match, or all ordered candidates on a miss. */
	checked: number;
	/** Parent-supplied active-ancestry distance of the selected candidate. */
	distance?: number;
	/** Bounded non-sensitive reason for a local miss. */
	reason?: SharedCheckpointMissReason;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const METADATA_KEYS = new Set([
	"version",
	"scopeHash",
	"requestHash",
	"prefixHash",
	"inputCount",
	"createdAt",
	"expiresAt",
]);

/** Type guard: structural validation of persisted v2 metadata, including unknown keys. */
export function isSharedResponseCheckpoint(value: unknown): value is SharedResponseCheckpoint {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const candidate = value as Record<string, unknown>;
	if (Object.keys(candidate).some((key) => !METADATA_KEYS.has(key))) return false;
	if (candidate.version !== SHARED_RESPONSE_CHECKPOINT_VERSION) return false;
	if (typeof candidate.scopeHash !== "string" || !HEX_64.test(candidate.scopeHash)) return false;
	if (typeof candidate.requestHash !== "string" || !HEX_64.test(candidate.requestHash)) return false;
	if (typeof candidate.prefixHash !== "string" || !HEX_64.test(candidate.prefixHash)) return false;
	if (typeof candidate.inputCount !== "number" || !Number.isInteger(candidate.inputCount)) return false;
	if (candidate.inputCount <= 0) return false;
	if (typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt)) return false;
	if (candidate.createdAt < 0) return false;
	if (candidate.expiresAt !== undefined) {
		if (typeof candidate.expiresAt !== "number" || !Number.isFinite(candidate.expiresAt)) return false;
	}
	return true;
}

// ============================================================================
// Settings-independent request compatibility hash
// ============================================================================

/** Wire framing, storage control and the exact settings the shared-history contract treats as current-turn values. */
const COMPATIBILITY_EXCLUDED_KEYS = new Set([
	"input",
	"previous_response_id",
	"stream",
	"type",
	"store",
	"model",
	"tools",
	"tool_choice",
	"parallel_tool_calls",
	"instructions",
	"temperature",
	"top_p",
	"max_output_tokens",
	"service_tier",
]);

function compatibilityEnvelope(request: Record<string, unknown>): Record<string, unknown> {
	const envelope: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(request)) {
		if (COMPATIBILITY_EXCLUDED_KEYS.has(key)) continue;
		if (key === "reasoning" && value && typeof value === "object" && !Array.isArray(value)) {
			// Only effort is a designated per-turn setting; summary and future
			// reasoning fields remain strict compatibility data.
			const { effort: _effort, ...rest } = value as Record<string, unknown>;
			if (Object.keys(rest).length > 0) envelope[key] = rest;
			continue;
		}
		envelope[key] = value;
	}
	return envelope;
}

async function sharedRequestHash(request: Record<string, unknown>): Promise<string> {
	return hashCanonical(compatibilityEnvelope(request));
}

// ============================================================================
// Ordered prefix hash chain
// ============================================================================

const CHAIN_EMPTY = "shared-checkpoint-v2-empty";
const CHAIN_ITEM_TAG = "shared-checkpoint-v2-item";
const CHAIN_PREFIX_TAG = "shared-checkpoint-v2-prefix";

async function nextPrefixState(state: string, canonicalItem: string): Promise<string> {
	return sha256Hex(canonicalJson([CHAIN_ITEM_TAG, state, canonicalItem]));
}

async function boundPrefixHash(responseId: string, inputCount: number, state: string): Promise<string> {
	return sha256Hex(canonicalJson([CHAIN_PREFIX_TAG, responseId, inputCount, state]));
}

/** Hash an encoded prefix once, while proving that it starts with the request's full input. */
async function capturePrefixHash(
	responseId: string,
	encodedPrefix: readonly unknown[],
	requestInput: readonly unknown[],
): Promise<string | undefined> {
	let state = CHAIN_EMPTY;
	for (let index = 0; index < encodedPrefix.length; index++) {
		const canonicalItem = canonicalJson(encodedPrefix[index]);
		if (index < requestInput.length && canonicalItem !== canonicalJson(requestInput[index])) return undefined;
		state = await nextPrefixState(state, canonicalItem);
	}
	return boundPrefixHash(responseId, encodedPrefix.length, state);
}

/** Compute just the chain states candidates can use, in one pass over the current input. */
async function currentPrefixStates(
	input: readonly unknown[],
	targetCounts: ReadonlySet<number>,
): Promise<Map<number, string>> {
	const states = new Map<number, string>();
	// Stop at the last requested prefix, without spreading a long session onto the stack.
	let maxTarget = 0;
	for (const count of targetCounts) maxTarget = Math.max(maxTarget, count);
	let state = CHAIN_EMPTY;
	for (let index = 0; index < input.length; index++) {
		state = await nextPrefixState(state, canonicalJson(input[index]));
		const count = index + 1;
		if (targetCounts.has(count)) states.set(count, state);
		if (count === maxTarget) break;
	}
	return states;
}

// ============================================================================
// Capture
// ============================================================================

/**
 * Build v2 checkpoint metadata for a completed stored response, or undefined
 * when ineligible. The caller remains responsible for terminal/output equality
 * and store:true evidence; this kernel verifies the logical prefix baseline.
 */
export async function captureSharedCheckpoint(
	params: CaptureCheckpointParams,
): Promise<SharedResponseCheckpoint | undefined> {
	if (!params.completed || !params.stored || !params.fullHistory) return undefined;
	if (typeof params.responseId !== "string" || params.responseId.length === 0) return undefined;
	if (typeof params.scopeHash !== "string" || !HEX_64.test(params.scopeHash)) return undefined;
	if (!Number.isFinite(params.now) || params.now < 0) return undefined;
	if (params.expiresAt !== undefined && !Number.isFinite(params.expiresAt)) return undefined;
	const input = Array.isArray(params.request.input) ? (params.request.input as unknown[]) : undefined;
	if (!input || params.encodedPrefix.length <= input.length) return undefined;
	const [requestHash, prefixHash] = await Promise.all([
		sharedRequestHash(params.request),
		capturePrefixHash(params.responseId, params.encodedPrefix, input),
	]);
	if (!prefixHash) return undefined;
	return {
		version: SHARED_RESPONSE_CHECKPOINT_VERSION,
		scopeHash: params.scopeHash,
		requestHash,
		prefixHash,
		inputCount: params.encodedPrefix.length,
		createdAt: params.now,
		...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
	};
}

// ============================================================================
// Conservative encoded-input safety validation
// ============================================================================

type ItemKind = "input" | "output" | "unsafe";

function validStatus(record: Record<string, unknown>): boolean {
	return record.status === undefined || record.status === "completed";
}

function classifyEncodedItem(item: unknown): ItemKind {
	if (!item || typeof item !== "object" || Array.isArray(item)) return "unsafe";
	const record = item as Record<string, unknown>;
	const type = record.type;
	if (!validStatus(record)) return "unsafe";
	if (type === "function_call_output" || type === "custom_tool_call_output") {
		return typeof record.call_id === "string" && record.call_id.length > 0
			&& (typeof record.output === "string" || Array.isArray(record.output)) ? "input" : "unsafe";
	}
	if (type === "function_call" || type === "custom_tool_call") {
		return typeof record.call_id === "string" && record.call_id.length > 0
			&& typeof record.name === "string" && record.name.length > 0
			&& typeof (type === "function_call" ? record.arguments : record.input) === "string" ? "output" : "unsafe";
	}
	if (type === "reasoning") {
		if (typeof record.id !== "string" || record.id.length === 0) return "unsafe";
		if (record.encrypted_content !== undefined && typeof record.encrypted_content !== "string") return "unsafe";
		if (record.summary !== undefined && !Array.isArray(record.summary)) return "unsafe";
		return "output";
	}
	if (type === "message" || type === undefined) {
		if (typeof record.content !== "string" && !Array.isArray(record.content)) return "unsafe";
		if (record.role === "user" || record.role === "system" || record.role === "developer") return "input";
		if (type === "message" && record.role === "assistant") {
			return typeof record.id === "string" && record.id.length > 0 ? "output" : "unsafe";
		}
	}
	// item_reference, server-side tool artifacts and unknown types are opaque in
	// ways this local kernel cannot prove complete. Fail closed.
	return "unsafe";
}

function toolPairsComplete(input: readonly unknown[], kinds: readonly ItemKind[]): boolean {
	const open = new Map<string, "function_call" | "custom_tool_call">();
	const calls = new Set<string>();
	for (let index = 0; index < input.length; index++) {
		if (kinds[index] === "unsafe") return false;
		const item = input[index] as Record<string, unknown>;
		const type = item.type;
		if (type === "function_call" || type === "custom_tool_call") {
			const callId = item.call_id as string;
			if (calls.has(callId)) return false;
			calls.add(callId);
			open.set(callId, type);
		} else if (type === "function_call_output" || type === "custom_tool_call_output") {
			const callId = item.call_id as string;
			const expected = type === "function_call_output" ? "function_call" : "custom_tool_call";
			if (open.get(callId) !== expected) return false;
			open.delete(callId);
		} else if (open.size > 0) {
			// A later result cannot complete a call across an unrelated turn.
			return false;
		}
	}
	return open.size === 0;
}

interface InputSafety {
	valid: boolean;
	kinds: ItemKind[];
}

function analyzeInputSafety(input: readonly unknown[]): InputSafety {
	const kinds = input.map(classifyEncodedItem);
	return { valid: toolPairsComplete(input, kinds), kinds };
}

function suffixIsCompleteTurnInput(input: readonly unknown[], safety: InputSafety, split: number): boolean {
	if (!safety.valid || split >= input.length) return false;
	// A nonempty wire suffix is not enough: the current generation needs a real
	// trailing input item, not only another reconstructed assistant output. The
	// first post-split item must be input too; output there can only be a
	// fragment of the checkpointed turn. A tool result is input, so a result
	// immediately after the split correctly permits the next intervening output.
	return safety.kinds[input.length - 1] === "input" && safety.kinds[split] === "input";
}

// ============================================================================
// Selection / planning
// ============================================================================

interface OrderedCandidate {
	candidate: CheckpointCandidate & { distance: number };
	index: number;
	meta?: SharedResponseCheckpoint;
}

function candidateDistance(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function miss(reason: SharedCheckpointMissReason, checked = 0): SharedCheckpointPlanResult {
	return { checked, reason };
}

/**
 * Select the longest valid verified prefix from eligible active-ancestry
 * candidates. Candidates are checked in descending represented input length;
 * smaller parent-supplied distance wins ties. No remote probing happens here.
 */
export async function planSharedCheckpoint(params: {
	request: Record<string, unknown>;
	candidates: readonly (CheckpointCandidate & { distance: number })[];
	scopeHash: string;
	now: number;
}): Promise<SharedCheckpointPlanResult> {
	const request = params.request;
	if (request.previous_response_id !== undefined) return miss("caller_parent");
	const input = request.input;
	if (!Array.isArray(input)) return miss("invalid_input");
	if (params.candidates.length === 0) return miss("no_candidates");

	const ordered: OrderedCandidate[] = params.candidates
		.map((candidate, index) => ({
			candidate,
			index,
			meta: isSharedResponseCheckpoint(candidate.responseCheckpoint) ? candidate.responseCheckpoint : undefined,
		}))
		.sort((a, b) => {
			const countA = a.meta?.inputCount ?? -1;
			const countB = b.meta?.inputCount ?? -1;
			if (countA !== countB) return countB - countA;
			const distanceA = candidateDistance(a.candidate.distance, Number.MAX_SAFE_INTEGER - a.index);
			const distanceB = candidateDistance(b.candidate.distance, Number.MAX_SAFE_INTEGER - b.index);
			if (distanceA !== distanceB) return distanceA - distanceB;
			return a.index - b.index;
		});

	const targetCounts = new Set<number>();
	for (const entry of ordered) {
		if (entry.meta && entry.meta.inputCount < input.length) targetCounts.add(entry.meta.inputCount);
	}
	const [requestHash, prefixStates] = await Promise.all([
		sharedRequestHash(request),
		currentPrefixStates(input, targetCounts),
	]);
	const safety = analyzeInputSafety(input);

	let checked = 0;
	let firstReason: SharedCheckpointMissReason | undefined;
	for (const entry of ordered) {
		checked++;
		const fail = (reason: SharedCheckpointMissReason) => {
			firstReason ??= reason;
		};
		const meta = entry.meta;
		if (!meta || typeof entry.candidate.responseId !== "string" || entry.candidate.responseId.length === 0) {
			fail("unsupported_checkpoint");
			continue;
		}
		if (meta.scopeHash !== params.scopeHash) {
			fail("scope_mismatch");
			continue;
		}
		if (meta.expiresAt !== undefined && meta.expiresAt <= params.now) {
			fail("expired");
			continue;
		}
		if (meta.inputCount >= input.length) {
			fail("empty_suffix");
			continue;
		}
		if (meta.requestHash !== requestHash) {
			fail("request_mismatch");
			continue;
		}
		const state = prefixStates.get(meta.inputCount);
		if (!state) {
			fail("prefix_mismatch");
			continue;
		}
		const prefixHash = await boundPrefixHash(entry.candidate.responseId, meta.inputCount, state);
		if (prefixHash !== meta.prefixHash) {
			fail("prefix_mismatch");
			continue;
		}
		if (!suffixIsCompleteTurnInput(input, safety, meta.inputCount)) {
			fail("unsafe_suffix");
			continue;
		}
		const delta = input.slice(meta.inputCount);
		return {
			plan: {
				request: { ...request, previous_response_id: entry.candidate.responseId, input: delta },
				previousResponseId: entry.candidate.responseId,
				matchedInputCount: meta.inputCount,
			},
			checked,
			distance: entry.candidate.distance,
		};
	}
	return { checked, reason: firstReason ?? "unsupported_checkpoint" };
}
