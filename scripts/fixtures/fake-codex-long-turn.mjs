#!/usr/bin/env node
// Fake `codex app-server --stdio` for long-turn timeout tests. The turn lasts FAKE_CODEX_TURN_MS
// and, by default, runs one simulated long command (for example a queue wait) that prints
// nothing. Options:
//   FAKE_CODEX_PROGRESS_EVERY_MS  agent messages while the command runs
//   FAKE_CODEX_STREAM_EVERY_MS    no command: the model streams message deltas instead
//   FAKE_CODEX_STUCK=1            no command and no event at all after turn/started
//   FAKE_CODEX_IGNORE_INTERRUPT / FAKE_CODEX_IGNORE_EOF / FAKE_CODEX_IGNORE_SIGTERM = 1
// It records its pid and every interrupt, stdin EOF and SIGTERM it receives
// (FAKE_CODEX_RECORD_FILE) so tests can see how the bridge stopped it.

import { runFakeCodex } from "./fake-codex-app-server-core.mjs";

const turnMs = Number(process.env.FAKE_CODEX_TURN_MS || 1_000);
const progressEveryMs = Number(process.env.FAKE_CODEX_PROGRESS_EVERY_MS || 0);
const streamEveryMs = Number(process.env.FAKE_CODEX_STREAM_EVERY_MS || 0);
const stuck = process.env.FAKE_CODEX_STUCK === "1";

runFakeCodex({
  threadIdFor: () => "44444444-4444-4444-8444-444444444444",
  runTurn(turn) {
    if (stuck) return;
    const withCommand = streamEveryMs <= 0;
    if (withCommand) {
      turn.item("started", { id: "command-1", type: "commandExecution", command: "simulated-queue-wait", status: "inProgress", aggregatedOutput: null, exitCode: null });
    }
    let ticks = 0;
    if (progressEveryMs > 0) {
      turn.every(progressEveryMs, () => {
        ticks += 1;
        turn.item("completed", { id: `message-${ticks}`, type: "agentMessage", text: `Still waiting in the simulated queue (${ticks}).`, phase: "commentary" });
      });
    }
    if (streamEveryMs > 0) {
      turn.every(streamEveryMs, () => {
        ticks += 1;
        turn.emit("item/agentMessage/delta", { itemId: "message-stream", delta: `token ${ticks} ` });
      });
    }
    turn.after(turnMs, () => {
      if (withCommand) {
        turn.item("completed", { id: "command-1", type: "commandExecution", command: "simulated-queue-wait", status: "completed", aggregatedOutput: "", exitCode: 0 });
      }
      turn.item("completed", { id: "message-final", type: "agentMessage", text: "FAKE_LONG_TURN_COMPLETE", phase: "final_answer" });
      turn.record({ event: "completed" });
      turn.complete("completed");
    });
  },
});
