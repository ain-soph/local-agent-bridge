#!/usr/bin/env node
// Fake `codex app-server --stdio` for adapter tests: one scripted turn with a message, a
// command, an optional github_review MCP call, and a final message. Records every JSON-RPC
// request in FAKE_CODEX_ARGS_FILE.

import { runFakeCodex } from "./fake-codex-app-server-core.mjs";

const overloadedModels = new Set(
  (process.env.FAKE_CODEX_OVERLOAD_MODELS || "").split(",").map((value) => value.trim()).filter(Boolean),
);

runFakeCodex({
  threadIdFor: (params) => (overloadedModels.has(params.model || "default")
    ? "22222222-2222-4222-8222-222222222222"
    : "11111111-1111-4111-8111-111111111111"),
  runTurn(turn) {
    if (turn.prompt === "FAKE_NON_OVERLOAD_FAILURE") {
      turn.emit("error", { error: { message: "Codex authentication failed.", codexErrorInfo: "unauthorized" }, willRetry: false });
      turn.complete("failed", { message: "Codex authentication failed.", codexErrorInfo: "unauthorized" });
      return;
    }
    if (overloadedModels.has(turn.model)) {
      const error = { message: "We're experiencing high demand right now; please retry.", codexErrorInfo: "serverOverloaded" };
      turn.emit("error", { error, willRetry: false });
      turn.complete("failed", error);
      return;
    }
    const reviewEventMode = turn.prompt === "ambiguous review publication"
      ? "ambiguous"
      : process.env.FAKE_CODEX_REVIEW_TOOL_EVENT;
    turn.item("completed", { id: "message-1", type: "agentMessage", text: "Inspecting the relevant files.", phase: "commentary" });
    turn.item("started", { id: "command-1", type: "commandExecution", command: "test", status: "inProgress", aggregatedOutput: null, exitCode: null });
    turn.emit("item/commandExecution/outputDelta", { itemId: "command-1", delta: "ok\n" });
    turn.item("completed", { id: "command-1", type: "commandExecution", command: "test", status: "completed", aggregatedOutput: "ok\n", exitCode: 0 });
    if (reviewEventMode) {
      turn.item("started", { id: "review-1", type: "mcpToolCall", server: "github_review", tool: "submit_pr_review", status: "inProgress" });
      turn.item("completed", { id: "review-1", type: "mcpToolCall", server: "github_review", tool: "submit_pr_review", ...(reviewEventMode === "ambiguous" ? {} : { status: "completed" }), error: null });
    }
    turn.emit("item/agentMessage/delta", { itemId: "message-2", delta: "FAKE_CODEX" });
    turn.item("completed", { id: "message-2", type: "agentMessage", text: "FAKE_CODEX_COMPLETE", phase: "final_answer" });
    turn.complete("completed");
  },
});
