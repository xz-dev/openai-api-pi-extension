import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { captureCheckpoint, canonicalJson } from "../src/response-checkpoints.ts";
import {
	captureSharedCheckpoint,
	isSharedResponseCheckpoint,
	planSharedCheckpoint,
	SHARED_CHECKPOINT_MISS_REASONS,
} from "../src/shared-checkpoints.ts";

const NOW = 1_760_000_000_000;
const SCOPE_A = "a".repeat(64);
const SCOPE_B = "b".repeat(64);

function userInput(text: string) {
	return { role: "user", content: [{ type: "input_text", text }] };
}
function systemInput(text: string) {
	return { role: "system", content: text };
}
function assistantItem(text: string, id: string) {
	return {
		type: "message",
		id,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
}
function reasoningItem(id: string, encrypted = `enc_${id}`) {
	return { type: "reasoning", id, summary: [], encrypted_content: encrypted };
}
function functionCallItem(callId: string, itemId = `fc_${callId}`, args = '{"x":1}') {
	return { type: "function_call", id: itemId, call_id: callId, name: "do_thing", arguments: args };
}
function customCallItem(callId: string, itemId = `ctc_${callId}`) {
	return { type: "custom_tool_call", id: itemId, call_id: callId, name: "lookup", input: "query" };
}
function toolOutputItem(callId: string, output = "result") {
	return { type: "function_call_output", call_id: callId, output };
}
function customOutputItem(callId: string, output = "result") {
	return { type: "custom_tool_call_output", call_id: callId, output };
}

function baseRequest(input: unknown[]) {
	return {
		model: "gpt-5.5",
		store: true,
		input,
		instructions: "original instructions",
		reasoning: { effort: "medium", summary: "auto" },
		temperature: 0.2,
		top_p: 0.9,
		max_output_tokens: 256,
		service_tier: "auto",
		tools: [{ type: "function", name: "do_thing", parameters: { type: "object" } }],
		tool_choice: "auto",
		parallel_tool_calls: true,
	};
}

async function captureTurn(
	request: Record<string, unknown>,
	responseId: string,
	output: readonly unknown[],
	overrides: Record<string, unknown> = {},
) {
	const input = request.input as unknown[];
	return captureSharedCheckpoint({
		request,
		responseId,
		encodedPrefix: [...input, ...output],
		scopeHash: SCOPE_A,
		completed: true,
		stored: true,
		fullHistory: true,
		now: NOW,
		...overrides,
	});
}

async function twoTurnFixture() {
	const inputA = [systemInput("system"), userInput("A")];
	const requestA = baseRequest(inputA);
	const outputA = [assistantItem("answer A", "msg_a")];
	const metaA = (await captureTurn(requestA, "resp_a", outputA))!;

	const inputB = [...inputA, ...outputA, userInput("B")];
	const requestB = baseRequest(inputB);
	const outputB = [assistantItem("answer B", "msg_b")];
	const metaB = (await captureTurn(requestB, "resp_b", outputB))!;

	const input = [...inputB, ...outputB, userInput("C")];
	const request = baseRequest(input);
	return { inputA, outputA, metaA, inputB, outputB, metaB, input, request };
}

function candidates(entries: readonly [string, unknown, number][]) {
	return entries.map(([responseId, responseCheckpoint, distance]) => ({ responseId, responseCheckpoint, distance }));
}

async function plan(request: Record<string, unknown>, list: ReturnType<typeof candidates>, now = NOW + 1) {
	return planSharedCheckpoint({ request, candidates: list, scopeHash: SCOPE_A, now });
}

describe("captureSharedCheckpoint", () => {
	it("captures bounded v2 metadata without payload or response ID material", async () => {
		const request = baseRequest([userInput("secret input")]);
		const meta = (await captureTurn(request, "resp_secret", [assistantItem("secret output", "msg_1")]))!;
		assert.equal(meta.version, 2);
		assert.equal(meta.inputCount, 2);
		assert.equal(meta.createdAt, NOW);
		assert.deepEqual(Object.keys(meta).sort(), [
			"createdAt",
			"inputCount",
			"prefixHash",
			"requestHash",
			"scopeHash",
			"version",
		]);
		assert.equal(isSharedResponseCheckpoint(meta), true);
		assert.equal(isSharedResponseCheckpoint(JSON.parse(JSON.stringify(meta))), true);
		const serialized = JSON.stringify(meta);
		assert.equal(serialized.includes("secret"), false);
		assert.equal(serialized.includes("resp_secret"), false);
	});

	it("refuses ineligible or logically inconsistent captures", async () => {
		const request = baseRequest([userInput("A")]);
		const output = [assistantItem("A", "msg_a")];
		for (const overrides of [
			{ completed: false },
			{ stored: false },
			{ fullHistory: false },
			{ responseId: "" },
			{ scopeHash: "not-a-scope" },
			{ encodedPrefix: [...(request.input as unknown[])] },
			{ encodedPrefix: [userInput("edited"), ...output] },
		]) {
			assert.equal(await captureTurn(request, "resp_a", output, overrides), undefined);
		}
	});
});

describe("planSharedCheckpoint selection", () => {
	it("selects the longest matching checkpoint and sends only the exact suffix", async () => {
		const { metaA, metaB, request } = await twoTurnFixture();
		const result = await plan(request, candidates([
			["resp_a", metaA, 2],
			["resp_b", metaB, 1],
		]));
		assert.equal(result.checked, 1);
		assert.equal(result.distance, 1);
		assert.equal(result.reason, undefined);
		assert.equal(result.plan?.previousResponseId, "resp_b");
		assert.equal(result.plan?.matchedInputCount, 5);
		assert.deepEqual(result.plan?.request.input, [userInput("C")]);
		assert.equal((request as Record<string, unknown>).previous_response_id, undefined);
	});

	it("falls back to an older longest valid prefix when recent history is transformed", async () => {
		const { metaA, inputA, outputA, inputB, outputB, metaB } = await twoTurnFixture();
		// B's encoded output changed after A (for example a target-model transform),
		// so B no longer matches but A still does. The transformed item is sent in A's suffix.
		const transformedB = [{ ...outputB[0], content: [{ type: "output_text", text: "answer B transformed", annotations: [] }] }];
		const input = [...inputB, ...transformedB, userInput("C")];
		const request = baseRequest(input);
		const result = await plan(request, candidates([
			["resp_b", metaB, 1],
			["resp_a", metaA, 2],
		]));
		assert.equal(result.checked, 2);
		assert.equal(result.plan?.previousResponseId, "resp_a");
		assert.deepEqual(result.plan?.request.input, [userInput("B"), ...transformedB, userInput("C")]);
		assert.equal(inputA.length + outputA.length, result.plan?.matchedInputCount);
	});

	it("uses nearest ancestry distance to break equal-length ties", async () => {
		const requestA = baseRequest([userInput("same")]);
		const output = [assistantItem("same answer", "msg_same")];
		const far = (await captureTurn(requestA, "resp_far", output))!;
		const near = (await captureTurn(requestA, "resp_near", output))!;
		const request = baseRequest([...(requestA.input as unknown[]), ...output, userInput("next")]);
		const result = await plan(request, candidates([
			["resp_far", far, 4],
			["resp_near", near, 1],
		]));
		assert.equal(result.checked, 1);
		assert.equal(result.distance, 1);
		assert.equal(result.plan?.previousResponseId, "resp_near");
	});

	it("accepts a tool result immediately after the split plus complete intervening call/result rounds", async () => {
		const initial = [userInput("use tools")];
		const requestA = baseRequest(initial);
		const outputA = [reasoningItem("rs_a"), functionCallItem("call_a")];
		const metaA = (await captureTurn(requestA, "resp_tool_a", outputA))!;
		const input = [
			...initial,
			...outputA,
			toolOutputItem("call_a", "first result"),
			assistantItem("tool finished", "msg_tool"),
			reasoningItem("rs_b"),
			functionCallItem("call_b"),
			toolOutputItem("call_b", "second result"),
			userInput("next question"),
		];
		const request = baseRequest(input);
		const result = await plan(request, candidates([["resp_tool_a", metaA, 1]]));
		assert.equal(result.reason, undefined);
		assert.equal(result.plan?.previousResponseId, "resp_tool_a");
		assert.deepEqual(result.plan?.request.input, input.slice(metaA.inputCount));
		assert.deepEqual((result.plan?.request.input as unknown[])[0], toolOutputItem("call_a", "first result"));
	});

	it("accepts complete custom tool pairs and rejects cross-type pair confusion", async () => {
		const initial = [userInput("custom")];
		const outputA = [customCallItem("custom_a")];
		const metaA = (await captureTurn(baseRequest(initial), "resp_custom", outputA))!;
		const validInput = [...initial, ...outputA, customOutputItem("custom_a"), userInput("next")];
		const valid = await plan(baseRequest(validInput), candidates([["resp_custom", metaA, 1]]));
		assert.equal(valid.plan?.previousResponseId, "resp_custom");

		const confusedInput = [...initial, ...outputA, toolOutputItem("custom_a"), userInput("next")];
		const confused = await plan(baseRequest(confusedInput), candidates([["resp_custom", metaA, 1]]));
		assert.equal(confused.plan, undefined);
		assert.equal(confused.reason, "unsafe_suffix");
	});
});

describe("planSharedCheckpoint settings separation", () => {
	it("ignores only designated current-turn settings and preserves the new values", async () => {
		const { metaB, request } = await twoTurnFixture();
		const changed = {
			...request,
			model: "gpt-other",
			store: false,
			instructions: "new instructions",
			reasoning: { effort: "high", summary: "auto" },
			temperature: 0.8,
			top_p: 0.4,
			max_output_tokens: 64,
			service_tier: "priority",
			tools: [],
			tool_choice: "none",
			parallel_tool_calls: false,
			stream: true,
			type: "response.create",
		};
		for (const [field, value] of Object.entries(changed)) {
			const current = { ...request, [field]: value };
			const hit = await plan(current, candidates([["resp_b", metaB, 0]]));
			assert.deepEqual(hit.plan?.request, { ...current, previous_response_id: "resp_b", input: [userInput("C")] }, field);
		}
	});

	it("keeps undelegated and unknown request fields strict", async () => {
		const { metaB, request } = await twoTurnFixture();
		for (const changed of [
			{ ...request, custom_gateway_field: true },
			{ ...request, reasoning: { effort: "high", summary: "detailed" } },
			{ ...request, text: { format: { type: "json_object" } } },
		]) {
			const result = await plan(changed, candidates([["resp_b", metaB, 1]]));
			assert.equal(result.plan, undefined);
			assert.equal(result.reason, "request_mismatch");
		}
	});

	it("store:false may read an old stored parent without rewriting the caller's storage choice", async () => {
		const { metaB, request } = await twoTurnFixture();
		const result = await plan({ ...request, store: false }, candidates([["resp_b", metaB, 1]]));
		assert.equal(result.plan?.previousResponseId, "resp_b");
		assert.equal(result.plan?.request.store, false);
	});
});

describe("planSharedCheckpoint negative cases", () => {
	it("refuses caller-owned parents, empty suffixes, scope mismatches and expiry", async () => {
		const { metaB, input, request } = await twoTurnFixture();
		const fullCandidates = candidates([["resp_b", metaB, 1]]);
		assert.equal((await plan({ ...request, previous_response_id: "resp_caller" }, fullCandidates)).reason, "caller_parent");
		assert.equal((await plan(baseRequest(input.slice(0, metaB.inputCount)), fullCandidates)).reason, "empty_suffix");
		assert.equal((await planSharedCheckpoint({
			request,
			candidates: fullCandidates,
			scopeHash: SCOPE_B,
			now: NOW + 1,
		})).reason, "scope_mismatch");
		const expiring = { ...metaB, expiresAt: NOW + 10 };
		assert.equal((await plan(request, candidates([["resp_b", expiring, 1]]), NOW + 10)).reason, "expired");
	});

	it("ignores v1, malformed and unknown-key metadata fail-closed", async () => {
		const { metaB, request } = await twoTurnFixture();
		const v1 = await captureCheckpoint({
			request: baseRequest([userInput("old")]),
			responseId: "resp_old",
			encodedPrefix: [userInput("old"), assistantItem("old", "msg_old")],
			scopeHash: SCOPE_A,
			completed: true,
			stored: true,
			fullHistory: true,
			now: NOW,
		});
		for (const metadata of [
			v1,
			{ version: 99 },
			{ ...metaB, extra: true },
			{ ...metaB, scopeHash: "c".repeat(64) },
		]) {
			const result = await plan(request, candidates([["resp_b", metadata, 1]]));
			assert.equal(result.plan, undefined);
			assert.equal(result.reason, metadata === v1 || (metadata as { version?: unknown }).version === 99 || (metadata as { extra?: unknown }).extra ? "unsupported_checkpoint" : "scope_mismatch");
		}
	});

	it("rejects edited prefix history and changed tool history rather than combining stale parents", async () => {
		const { metaA, metaB, inputB, outputB } = await twoTurnFixture();
		const editedEarlyUser = [userInput("edited A"), ...inputB.slice(1), ...outputB, userInput("C")];
		// inputB starts with system, so edit the actual user at index 1 instead.
		editedEarlyUser[0] = systemInput("system");
		editedEarlyUser[1] = userInput("edited A");
		const miss = await plan(baseRequest(editedEarlyUser), candidates([
			["resp_b", metaB, 1],
			["resp_a", metaA, 2],
		]));
		assert.equal(miss.plan, undefined);
		assert.equal(miss.reason, "prefix_mismatch");

		const initial = [userInput("tool")];
		const outputA = [functionCallItem("call_original")];
		const metaToolA = (await captureTurn(baseRequest(initial), "resp_tool_original", outputA))!;
		const changedPairInput = [
			...initial,
			{ ...outputA[0], call_id: "call_transformed" },
			toolOutputItem("call_transformed"),
			userInput("next"),
		];
		const transformed = await plan(baseRequest(changedPairInput), candidates([["resp_tool_original", metaToolA, 1]]));
		assert.equal(transformed.plan, undefined);
		assert.equal(transformed.reason, "prefix_mismatch");
	});

	it("rejects unsafe opaque items, historical fragments and incomplete tool pairs", async () => {
		const initial = [userInput("start")];
		const outputA = [assistantItem("done", "msg_a")];
		const metaA = (await captureTurn(baseRequest(initial), "resp_a", outputA))!;
		const base = [...initial, ...outputA];
		const cases: [string, unknown[]][] = [
			["opaque server artifact", [...base, userInput("middle"), { type: "mcp_call", id: "mcp_1" }, userInput("next")]],
			["assistant fragment immediately after split", [...base, assistantItem("fragment", "msg_fragment"), userInput("next")]],
			["suffix ending in reconstructed output", [...base, userInput("middle"), assistantItem("output", "msg_output")]],
			["unmatched tool result", [...base, toolOutputItem("missing_call"), userInput("next")]],
			["late result", [...base, userInput("middle"), functionCallItem("a"), userInput("unrelated"), toolOutputItem("a")]],
			["missing arguments", [...base, userInput("middle"), { ...functionCallItem("a"), arguments: undefined }, toolOutputItem("a")]],
			["missing output", [...base, userInput("middle"), functionCallItem("a"), { type: "function_call_output", call_id: "a" }]],
			["duplicate result", [...base, userInput("middle"), functionCallItem("a"), toolOutputItem("a"), toolOutputItem("a")]],
			["duplicate call", [...base, userInput("middle"), functionCallItem("a"), functionCallItem("a"), toolOutputItem("a")]],
			["incomplete reasoning", [...base, userInput("middle"), { ...reasoningItem("a"), status: "in_progress" }, userInput("final")]],
		];
		for (const [name, input] of cases) {
			const result = await plan(baseRequest(input), candidates([["resp_a", metaA, 1]]));
			assert.equal(result.plan, undefined, name);
			assert.equal(result.reason, "unsafe_suffix", name);
		}

		const callOutput = [functionCallItem("open_call")];
		const callMeta = (await captureTurn(baseRequest(initial), "resp_call", callOutput))!;
		const incomplete = await plan(baseRequest([...initial, ...callOutput, userInput("next")]), candidates([["resp_call", callMeta, 1]]));
		assert.equal(incomplete.plan, undefined);
		assert.equal(incomplete.reason, "unsafe_suffix");
	});

	it("rejects unresolved calls interleaved with new turns and malformed calls/results", async () => {
		const initial = [userInput("start")];
		const outputA = [assistantItem("done", "msg_a")];
		const metaA = (await captureTurn(baseRequest(initial), "resp_a", outputA))!;
		const base = [...initial, ...outputA];
		const interleaved = [
			...base,
			userInput("first new input"),
			functionCallItem("orphaned_call"),
			userInput("unrelated interruption"),
			userInput("final input"),
		];
		const unresolved = await plan(baseRequest(interleaved), candidates([["resp_a", metaA, 1]]));
		assert.equal(unresolved.plan, undefined);
		assert.equal(unresolved.reason, "unsafe_suffix");

		const malformedCases: [string, unknown][] = [
			["call missing call_id", { type: "function_call", id: "fc_bad", name: "do_thing", arguments: "{}" }],
			["call missing name", { type: "function_call", id: "fc_bad", call_id: "bad_call", arguments: "{}" }],
			["in-progress call", { ...functionCallItem("bad_status"), status: "in_progress" }],
			["result missing call_id", { type: "function_call_output", output: "result" }],
			["result with non-string call_id", { type: "function_call_output", call_id: 7, output: "result" }],
		];
		for (const [name, malformed] of malformedCases) {
			const input = [...base, userInput("middle"), malformed, userInput("next")];
			const result = await plan(baseRequest(input), candidates([["resp_a", metaA, 1]]));
			assert.equal(result.plan, undefined, name);
			assert.equal(result.reason, "unsafe_suffix", name);
		}
	});

	it("uses only bounded non-sensitive miss reasons", async () => {
		const { metaB, request } = await twoTurnFixture();
		const result = await plan({ ...request, custom: true }, candidates([["resp_b", metaB, 1]]));
		assert.ok(SHARED_CHECKPOINT_MISS_REASONS.includes(result.reason!));
		assert.match(result.reason!, /^[a-z][a-z_]+$/);
	});
});

describe("bounded long-branch measurement", () => {
	it("measures recent, distant and miss planning without re-encoding per candidate", async () => {
		const turns = 300;
		const input: unknown[] = [];
		for (let turn = 0; turn < turns; turn++) {
			input.push(userInput(`turn ${turn}`), assistantItem(`answer ${turn}`, `msg_${turn}`));
		}
		input.push(userInput("new question"));
		const request = baseRequest(input);

		async function captureAt(turn: number, responseId: string) {
			const inputBeforeOutput = input.slice(0, turn * 2 + 1);
			const turnRequest = baseRequest(inputBeforeOutput);
			return (await captureSharedCheckpoint({
				request: turnRequest,
				responseId,
				encodedPrefix: input.slice(0, turn * 2 + 2),
				scopeHash: SCOPE_A,
				completed: true,
				stored: true,
				fullHistory: true,
				now: NOW,
			}))!;
		}
		const recentMeta = await captureAt(turns - 1, "resp_recent");
		const distantMeta = await captureAt(9, "resp_distant");
		const missCandidates = Array.from({ length: 24 }, (_, index) => ({
			responseId: `resp_miss_${index}`,
			responseCheckpoint: recentMeta,
			distance: index + 1,
		}));

		const fullInputBytes = Buffer.byteLength(canonicalJson(input), "utf8");
		async function once(list: readonly { responseId: string; responseCheckpoint?: unknown; distance: number }[]) {
			const started = performance.now();
			const result = await planSharedCheckpoint({ request, candidates: list, scopeHash: SCOPE_A, now: NOW + 1 });
			const elapsedMs = performance.now() - started;
			const transmittedBytes = result.plan
				? Buffer.byteLength(canonicalJson(result.plan.request.input), "utf8")
				: fullInputBytes;
			return { result, elapsedMs, transmittedBytes };
		}
		async function medianMeasurement(label: string, list: readonly { responseId: string; responseCheckpoint?: unknown; distance: number }[]) {
			const runs = [];
			for (let iteration = 0; iteration < 3; iteration++) runs.push(await once(list));
			runs.sort((a, b) => a.elapsedMs - b.elapsedMs);
			const median = runs[1];
			return {
				label,
				elapsedMs: Number(median.elapsedMs.toFixed(3)),
				checked: median.result.checked,
				matchedInputCount: median.result.plan?.matchedInputCount,
				fullInputBytes,
				transmittedInputBytes: median.transmittedBytes,
				plan: median.result.plan !== undefined,
			};
		}

		const measurements = [
			await medianMeasurement("recent", [{ responseId: "resp_recent", responseCheckpoint: recentMeta, distance: 1 }]),
			await medianMeasurement("distant", [{ responseId: "resp_distant", responseCheckpoint: distantMeta, distance: turns - 10 }]),
			await medianMeasurement("miss", missCandidates),
		];
		console.log(`shared-checkpoint long-branch measurement ${JSON.stringify(measurements.map(({ plan: _plan, ...rest }) => rest))}`);

		assert.equal(measurements[0].plan, true);
		assert.equal(measurements[0].matchedInputCount, turns * 2);
		assert.equal(measurements[1].plan, true);
		assert.equal(measurements[1].matchedInputCount, 20);
		assert.equal(measurements[2].plan, false);
		assert.equal(measurements[2].checked, 24);
		assert.ok(measurements[0].transmittedInputBytes < fullInputBytes / 10);
		assert.ok(measurements[1].transmittedInputBytes < fullInputBytes);
	});
});
