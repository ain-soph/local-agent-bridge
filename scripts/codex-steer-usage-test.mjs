// Codex token usage, wrapped verification commands and mid-turn steering, on the fake
// app-server (no model, no network, no GPU):
//   1. shell-wrapper normalization for verification matching (exact, never a substring match);
//   2. codex-bridge reports this turn's token usage (also after a resumed thread replays its
//      cumulative total) and matches `/bin/zsh -lc '...'` commands to configured ones;
//   3. codex-steer delivers turn/steer to the running turn and fails without one;
//   4. steer_collaboration goes broker -> worker -> codex-bridge -> app-server, and fails
//      explicitly when nothing runs or the running provider is not Codex;
//   5. budget.maxTokens stops a Codex collaboration once its reported tokens reach the limit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { normalizeReportedCommand, shellWords, unwrapShellCommand, verificationCommandIndex } from "../src/shell-command.mjs";

const root = resolve(import.meta.dirname, "..");
const temporary = await mkdtemp(join(tmpdir(), "codex-steer-usage-test-"));
const stateDirectory = join(temporary, "state");
const workspace = join(temporary, "workspace");
await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, "README.md"), "# steer fixture\n");
for (const args of [
  ["init", "-q"],
  ["config", "user.email", "bridge@example.test"],
  ["config", "user.name", "Bridge Test"],
  ["config", "commit.gpgsign", "false"],
  ["add", "README.md"],
  ["commit", "-qm", "fixture"],
]) {
  const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Unable to prepare the workspace fixture: ${result.stderr || result.stdout}`);
}
const fakeCodex = join(temporary, "codex");
await writeFile(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${resolve(root, "scripts/fixtures/fake-codex-steer-usage.mjs")}" "$@"\n`);
await chmod(fakeCodex, 0o700);

const cleanProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => (
  !name.startsWith("BRIDGE_")
  && !name.startsWith("FAKE_")
  && !name.startsWith("CODEX_BRIDGE_")
  && !["CLAUDE_BRIDGE_ACTIVE", "CODEX_BRIDGE_ACTIVE", "ANTIGRAVITY_BRIDGE_ACTIVE", "CODEX_HOME"].includes(name)
)));
const baseEnv = {
  ...cleanProcessEnv,
  AGENT_BRIDGE_TEST_MODE: "1",
  AGENT_BRIDGE_ATTENTION_NOTIFICATIONS: "0",
  AGENT_BRIDGE_KEEP_MODELS_WARM: "0",
  AGENT_BRIDGE_MODEL_FALLBACKS_CONFIG: join(temporary, "no-model-fallbacks.json"),
  NODE_BIN: process.execPath,
  BRIDGE_RUNTIME_ROOT: root,
  BRIDGE_WORKSPACE_ROOT: temporary,
  BRIDGE_COLLABORATION_DIR: stateDirectory,
  BRIDGE_SOURCE_CODEX_HOME: join(temporary, "codex-source-home"),
  BRIDGE_CODEX_HOME: join(temporary, "codex-home"),
  CODEX_BRIDGE_CODEX_BIN: fakeCodex,
  CODEX_BRIDGE_TERMINATE_GRACE_MS: "500",
  CLAUDE_BIN: resolve(root, "scripts/fake-claude.mjs"),
  AGY_BIN: "/bin/echo",
};
await mkdir(baseEnv.BRIDGE_SOURCE_CODEX_HOME, { recursive: true });

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
async function jsonLines(file) {
  try {
    return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}
async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function bridgeClient(name, env, script = "src/codex-bridge.mjs") {
  const client = new Client({ name, version: "1" });
  const transport = new StdioClientTransport({
    command: script.endsWith(".sh") ? "/bin/zsh" : process.execPath,
    args: [resolve(root, script)],
    cwd: root,
    env: { ...baseEnv, ...env },
    stderr: "pipe",
  });
  return { client, transport };
}
const text = (result) => result.content?.map((entry) => entry.text).join("\n") || "";
const view = async (client, id) => (await client.callTool({ name: "get_collaboration", arguments: { collaborationId: id, detail: "full", includeTurns: 10 } })).structuredContent;
const stopped = (status) => !["queued", "running", "recovering", "cancelling"].includes(status);

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`not ok - ${name}\n  ${String(error.stack || error.message).split("\n").slice(0, 8).join("\n  ")}`);
  }
}

try {
  await check("shell wrappers are undone exactly; anything else is left as is", async () => {
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test'"), "npm test");
    assert.equal(unwrapShellCommand("bash -c \"npm test\""), "npm test");
    assert.equal(unwrapShellCommand("/usr/bin/env-less/sh -c 'make check'"), "make check");
    assert.equal(unwrapShellCommand("/bin/bash -l -c 'npm test'"), "npm test");
    // Quotes inside: shlex-style '"'"' joins and backslash escapes inside double quotes.
    assert.equal(unwrapShellCommand(`/bin/zsh -lc 'echo '"'"'it works'"'"''`), "echo 'it works'");
    assert.equal(unwrapShellCommand(`/bin/zsh -lc "grep -n \\"a b\\" file.txt"`), `grep -n "a b" file.txt`);
    assert.equal(unwrapShellCommand(`/bin/zsh -lc 'npm test -- --grep "a b"'`), `npm test -- --grep "a b"`);
    assert.equal(unwrapShellCommand(`/bin/zsh -lc python\\ -m\\ pytest`), "python -m pytest");
    // Not plain wrappers.
    assert.equal(unwrapShellCommand("npm test"), null);
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test' ; rm -rf x"), null);
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'npm test' extra"), null);
    assert.equal(unwrapShellCommand("/bin/zsh -x 'npm test'"), null);
    assert.equal(unwrapShellCommand("python -c 'print(1)'"), null);
    assert.equal(unwrapShellCommand("/bin/zsh -lc 'unbalanced"), null);
    assert.equal(unwrapShellCommand(`/bin/zsh -lc "echo $HOME"`), null);
    assert.deepEqual(shellWords(`a 'b c' "d \\"e\\"" f\\ g`), ["a", "b c", `d "e"`, "f g"]);
    assert.equal(normalizeReportedCommand("  npm test  "), "npm test");
    const index = verificationCommandIndex(["npm test", `npm test -- --grep "a b"`]);
    assert.equal(index.get(normalizeReportedCommand("/bin/zsh -lc 'npm test'")), "npm test");
    assert.equal(index.get(normalizeReportedCommand(`/bin/zsh -lc 'npm test -- --grep "a b"'`)), `npm test -- --grep "a b"`);
    // No substring or prefix matching.
    assert.equal(index.get(normalizeReportedCommand("/bin/zsh -lc 'npm test --watch'")), undefined);
    assert.equal(index.get(normalizeReportedCommand("/bin/zsh -lc 'cd x && npm test'")), undefined);
  });

  await check("codex-bridge reports the turn's tokens and matches wrapped verification commands", async () => {
    const { client, transport } = bridgeClient("codex-usage", {});
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "codex", arguments: {
        prompt: "usage", cwd: workspace, verificationCommands: [`npm test -- --grep "a b"`, "npm test"],
      } });
      assert.notEqual(result.isError, true, text(result));
      const usage = result.structuredContent.usage;
      // 1000, the same total again (not counted twice), then +500.
      assert.equal(usage.tokens, 1500);
      assert.equal(usage.totalTokens, 1500);
      assert.equal(usage.outputTokens, 50);
      assert.equal(usage.updates, 3);
      assert.equal(usage.costUsd, 0);
      const [matched, ...rest] = result.structuredContent.verificationResults;
      assert.equal(rest.length, 0, "only the exact command matches, not its prefix npm test");
      assert.equal(matched.command, `npm test -- --grep "a b"`);
      assert.equal(matched.reportedCommand, `/bin/zsh -lc 'npm test -- --grep "a b"'`);
      assert.equal(matched.exitCode, 0);
      // A resumed thread first replays its cumulative total (50000) under the previous turn.
      await client.close();
      const resumed = bridgeClient("codex-usage-resume", { FAKE_CODEX_RESUME_TOTAL_TOKENS: "50000" });
      await resumed.client.connect(resumed.transport);
      try {
        const reply = await resumed.client.callTool({ name: "codex-reply", arguments: { prompt: "again", threadId: result.structuredContent.threadId, cwd: workspace } });
        assert.notEqual(reply.isError, true, text(reply));
        assert.equal(reply.structuredContent.usage.tokens, 1500, JSON.stringify(reply.structuredContent.usage));
      } finally {
        await resumed.client.close().catch(() => {});
      }
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("codex-steer reaches the running turn through turn/steer and fails without one", async () => {
    const recordFile = join(temporary, "steer.records.jsonl");
    const { client, transport } = bridgeClient("codex-steer", { FAKE_CODEX_WAIT_FOR_STEER: "1", FAKE_CODEX_RECORD_FILE: recordFile });
    await client.connect(transport);
    try {
      const idle = await client.callTool({ name: "codex-steer", arguments: { message: "too early" } });
      assert.equal(idle.isError, true);
      assert.match(text(idle), /No Codex turn is running/);
      const call = client.callTool({ name: "codex", arguments: { prompt: "wait for steer", cwd: workspace } }, undefined, { timeout: 30_000 });
      await until(async () => (await jsonLines(recordFile)).some((entry) => entry.event === "started"), 10_000, "app-server start");
      const steered = await until(async () => {
        const attempt = await client.callTool({ name: "codex-steer", arguments: { message: "use the second approach" } });
        return attempt.isError ? null : attempt;
      }, 10_000, "a steerable turn");
      assert.equal(steered.structuredContent.steered, true);
      assert.equal(steered.structuredContent.turnId, "turn-1");
      const wrongThread = await client.callTool({ name: "codex-steer", arguments: { message: "x", threadId: "other-thread" } });
      assert.equal(wrongThread.isError, true);
      const result = await call;
      assert.equal(result.structuredContent.content, "STEERED: use the second approach");
      assert.equal(result.structuredContent.steers.length, 1);
      const steerRecord = (await jsonLines(recordFile)).find((entry) => entry.event === "steer");
      assert.equal(steerRecord.turnId, "turn-1");
      const after = await client.callTool({ name: "codex-steer", arguments: { message: "late" } });
      assert.equal(after.isError, true);
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("steer_collaboration goes broker -> worker -> codex-bridge -> running Codex turn", async () => {
    const recordFile = join(temporary, "broker-steer.records.jsonl");
    const { client, transport } = bridgeClient("broker-steer", {
      FAKE_CODEX_WAIT_FOR_STEER: "1",
      FAKE_CODEX_RECORD_FILE: recordFile,
    }, "scripts/collaboration-bridge-mcp.sh");
    await client.connect(transport);
    try {
      const started = await client.callTool({
        name: "start_collaboration",
        arguments: { task: "Wait for a steering message", workspace, agents: ["codex"], mode: "review", maxTurns: 1, turnTimeoutSeconds: 120 },
      });
      assert.notEqual(started.isError, true, text(started));
      const id = started.structuredContent.id;
      await until(async () => (await view(client, id)).runtime?.activeCall?.phase === "provider_progress", 15_000, "an active Codex call");
      const steered = await until(async () => {
        const attempt = await client.callTool({ name: "steer_collaboration", arguments: { collaborationId: id, message: "switch to plan B" } });
        if (attempt.isError && /not started yet|nothing to steer/.test(text(attempt))) return null;
        return attempt;
      }, 15_000, "a steerable Codex turn");
      assert.notEqual(steered.isError, true, text(steered));
      assert.equal(steered.structuredContent.steered, true);
      assert.equal(steered.structuredContent.agent, "codex");
      assert.equal(steered.structuredContent.turnId, "turn-1");
      const done = await until(async () => {
        const current = await view(client, id);
        return stopped(current.status) ? current : null;
      }, 30_000, "the collaboration to stop");
      const events = await jsonLines(join(stateDirectory, `${id}.jsonl`));
      const steerEvent = events.find((event) => event.type === "agent_steered");
      assert.equal(steerEvent?.message, "switch to plan B", JSON.stringify(events.map((event) => event.type)));
      const turn = events.find((event) => event.type === "turn");
      assert.match(turn?.message || "", /STEERED: switch to plan B/);
      assert.equal(done.usage?.codex?.tokens, 1500, JSON.stringify(done.usage));
      const late = await client.callTool({ name: "steer_collaboration", arguments: { collaborationId: id, message: "too late" } });
      assert.equal(late.isError, true);
      assert.match(text(late), /no provider turn in progress/);
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("steer_collaboration refuses a running non-Codex turn", async () => {
    const { client, transport } = bridgeClient("broker-steer-claude", { FAKE_CLAUDE_DELAY_MS: "4000" }, "scripts/collaboration-bridge-mcp.sh");
    await client.connect(transport);
    try {
      const started = await client.callTool({
        name: "start_collaboration",
        arguments: { task: "A slow Claude turn", workspace, agents: ["claude"], mode: "review", maxTurns: 1, turnTimeoutSeconds: 120 },
      });
      assert.notEqual(started.isError, true, text(started));
      const id = started.structuredContent.id;
      await until(async () => (await view(client, id)).runtime?.activeCall?.agent === "claude", 15_000, "an active Claude call");
      const refused = await client.callTool({ name: "steer_collaboration", arguments: { collaborationId: id, message: "x" } });
      assert.equal(refused.isError, true);
      assert.match(text(refused), /running a claude turn; steering a running turn is supported only for Codex/);
      await until(async () => stopped((await view(client, id)).status), 30_000, "the Claude collaboration to stop");
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("budget.maxTokens stops a Codex collaboration once its reported tokens reach the limit", async () => {
    const { client, transport } = bridgeClient("broker-budget", {}, "scripts/collaboration-bridge-mcp.sh");
    await client.connect(transport);
    try {
      const started = await client.callTool({
        name: "start_collaboration",
        arguments: { task: "Spend tokens", workspace, agents: ["codex"], mode: "review", maxTurns: 4, turnTimeoutSeconds: 120, budget: { maxTokens: 1000 } },
      });
      assert.notEqual(started.isError, true, text(started));
      const id = started.structuredContent.id;
      const done = await until(async () => {
        const current = await view(client, id);
        return stopped(current.status) ? current : null;
      }, 30_000, "the collaboration to stop");
      assert.equal(done.status, "budget", `status ${done.status}`);
      assert.equal(done.budgetExceeded, true);
      assert.equal(done.usage.codex.tokens, 1500);
      assert.equal(done.usage.codex.turns, 1);
    } finally {
      await client.close().catch(() => {});
    }
  });
} finally {
  await rm(temporary, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`${failures.length} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log("Codex usage, steering and verification-matching tests passed without invoking a model.");
}
