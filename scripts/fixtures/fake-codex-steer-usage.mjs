#!/usr/bin/env node
// Fake `codex app-server --stdio` for token usage, wrapped verification commands and turn/steer.
// Each turn reports token usage three times (1000 tokens, the same total again, then +500), runs
// one verification command the way Codex reports it (/bin/zsh -lc '...'), and then:
//   FAKE_CODEX_WAIT_FOR_STEER=1  waits for turn/steer and answers "STEERED: <text>"
//   otherwise                    completes after FAKE_CODEX_TURN_MS (default 100 ms)

import { runFakeCodex } from "./fake-codex-app-server-core.mjs";

const waitForSteer = process.env.FAKE_CODEX_WAIT_FOR_STEER === "1";
const turnMs = Number(process.env.FAKE_CODEX_TURN_MS || 100);
const reported = process.env.FAKE_CODEX_REPORTED_COMMAND || "/bin/zsh -lc 'npm test -- --grep \"a b\"'";

runFakeCodex({
  threadIdFor: () => "55555555-5555-4555-8555-555555555555",
  runTurn(turn) {
    let base = Number(process.env.FAKE_CODEX_RESUME_TOTAL_TOKENS || 0);
    const usage = (grow) => {
      const last = { totalTokens: grow, inputTokens: grow - 50, cachedInputTokens: Math.floor(grow / 2), cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 20 };
      base += grow;
      const total = { totalTokens: base, inputTokens: base - 50, cachedInputTokens: Math.floor(base / 2), cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 20 };
      return { total, last, modelContextWindow: 258400 };
    };
    let current = usage(1000);
    turn.emit("thread/tokenUsage/updated", { tokenUsage: current });
    turn.emit("thread/tokenUsage/updated", { tokenUsage: current });
    turn.item("started", { id: "command-1", type: "commandExecution", command: reported, status: "inProgress", aggregatedOutput: null, exitCode: null });
    turn.item("completed", { id: "command-1", type: "commandExecution", command: reported, status: "completed", aggregatedOutput: "1 passing\n", exitCode: 0 });
    const finish = (text) => {
      current = usage(500);
      turn.emit("thread/tokenUsage/updated", { tokenUsage: current });
      turn.item("completed", { id: "message-final", type: "agentMessage", text, phase: "final_answer" });
      turn.record({ event: "completed", text });
      turn.complete("completed");
    };
    if (waitForSteer) turn.onSteer((text) => turn.after(50, () => finish(`STEERED: ${text}`)));
    else turn.after(turnMs, () => finish("FAKE_USAGE_COMPLETE"));
  },
});
