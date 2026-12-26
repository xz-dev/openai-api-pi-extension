import {
  appendAssistantMessageDiagnostic,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { isOutputStateEvent, isTransientNetworkError, ResponsesNetworkEofError, type BridgeNetworkFailure, type NetworkRecoveryBudget } from "./network-recovery.ts";

export type NetworkRecoveryAttempt = {
  stream: AssistantMessageEventStream;
  getNetworkFailure(): BridgeNetworkFailure | undefined;
  referenceRepairAttempted(): boolean;
};

function syntheticError(error: unknown): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-responses",
    provider: "openai-api-extension",
    model: "unknown",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

function failureMessage(output: AssistantMessage, failure: BridgeNetworkFailure): string {
  const cause = failure.error instanceof Error ? failure.error.message : undefined;
  return output.errorMessage || cause || "network transport failure";
}

function finalizeNetworkError(
  output: AssistantMessage,
  failure: BridgeNetworkFailure,
  budget: NetworkRecoveryBudget,
  outputObserved: boolean,
): void {
  const label = failure.transport === "websocket" ? "Responses WebSocket network error" : "Responses SSE network error";
  const waits = budget.scheduled;
  const suffix = waits > 0 ? ` after ${waits + 1} transport attempts` : "";
  // Stock Pi classifies only this display string and ignores no-replay diagnostics.
  // Keep retryable transport words and close codes out of it once output exists.
  output.errorMessage = outputObserved
    ? `Responses ${failure.transport === "websocket" ? "WS" : "SSE"} stream interrupted after partial output. Automatic replay stopped.`
    : `${label}${suffix}: ${failureMessage(output, failure)}`;
  const details = {
    transport: failure.transport,
    phase: failure.phase,
    recoveryAttempts: waits,
    outputObserved,
  };
  // Only the displayed error passes through the provider's credential redactor.
  appendAssistantMessageDiagnostic(output, {
    type: "provider_network_recovery_exhausted", timestamp: Date.now(), details,
  });
  if (!outputObserved) return;
  appendAssistantMessageDiagnostic(output, {
    type: "provider_response_no_regeneration",
    timestamp: Date.now(),
    details: { ...details, reason: "output_state_observed" },
  });
}

/**
 * Hides retryable attempt-terminal errors and restarts the whole provider stream
 * only while no assistant output state exists. Once output starts, events pass
 * through live and the partial result is terminal forever.
 */
export function wrapNetworkRecoveryStream(
  startAttempt: () => NetworkRecoveryAttempt,
  budget: NetworkRecoveryBudget,
  signal?: AbortSignal,
): AssistantMessageEventStream {
  const target = createAssistantMessageEventStream();
  void (async () => {
    let earlierUnknownPhase: "before_first_event" | "after_first_event" | undefined;
    for (;;) {
      const attempt = startAttempt();
      let heldStart: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
      let outputObserved = false;
      let terminal: Extract<AssistantMessageEvent, { type: "done" | "error" }> | undefined;
      for await (const event of attempt.stream) {
        if (event.type === "start") {
          if (!heldStart && !outputObserved) {
            heldStart = event;
            continue;
          }
        } else if (isOutputStateEvent(event)) {
          outputObserved = true;
        } else if (event.type === "done" || event.type === "error") {
          terminal = event;
          continue;
        }
        if (heldStart) {
          target.push(heldStart);
          heldStart = undefined;
        }
        target.push(event);
      }
      if (!terminal) {
        if (heldStart) target.push(heldStart);
        target.end();
        return;
      }
      const output = terminal.type === "done" ? terminal.message : terminal.error;
      outputObserved ||= output.content.length > 0;
      const failure = attempt.getNetworkFailure();
      // The HTTP reader can reach EOF before the SDK decodes a multiline error.
      // Only the parser's missing-terminal result confirms a clean but premature EOF.
      const premature = failure?.error instanceof ResponsesNetworkEofError;
      const transient = failure !== undefined && isTransientNetworkError(failure.error) &&
        (!premature || /^OpenAI Responses stream ended (?:before a terminal response event|without a stop reason)$/.test(output.errorMessage ?? ""));
      const referenceRepair = attempt.referenceRepairAttempted()
        || output.diagnostics?.some((diagnostic) => diagnostic.type === "provider_reference_repair_terminal") === true;
      const wsUnknown = output.diagnostics?.find((diagnostic) => diagnostic.type === "provider_ws_execution_unknown");
      if (
        terminal.type === "error" &&
        transient &&
        failure &&
        !outputObserved &&
        !referenceRepair &&
        output.stopReason === "error" &&
        !signal?.aborted &&
        await budget.beforeRetry(signal)
      ) {
        // Keep only the bridge's classification, never a hidden attempt's error or close reason.
        const phase = wsUnknown?.details?.phase;
        if (phase === "before_first_event" || phase === "after_first_event") earlierUnknownPhase ??= phase;
        continue;
      }
      if (terminal.type === "error" && signal?.aborted) {
        output.stopReason = "aborted";
        delete output.errorMessage;
        terminal = { ...terminal, reason: "aborted", error: output };
      } else if (terminal.type === "error" && transient && failure && output.stopReason === "error") {
        finalizeNetworkError(output, failure, budget, outputObserved);
      }
      if (earlierUnknownPhase && !wsUnknown && output.stopReason === "error") {
        appendAssistantMessageDiagnostic(output, {
          type: "provider_ws_execution_unknown", timestamp: Date.now(),
          details: { phase: earlierUnknownPhase, earlierAttempt: true },
        });
        output.errorMessage = `${output.errorMessage ?? "Request failed."} An earlier WS create may have reached the server; outcome unknown. Check before resubmitting.`;
      }
      if (heldStart) target.push(heldStart);
      target.push(terminal);
      return;
    }
  })().catch((error) => {
    target.push({ type: "error", reason: "error", error: syntheticError(error) });
  });
  return target;
}
