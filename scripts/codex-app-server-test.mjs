// Codex app-server adapter: what the delegated turn path guarantees beyond the progress
// and turn-limit tests. Runs on the fake app-server (no model, no network, no GPU):
//   1. cancel_collaboration interrupts the running Codex turn (turn/interrupt) through the
//      real broker and worker, before any signal, and leaves no process behind;
//   2. the app-server never outlives codex-bridge: client close interrupts and ends it, and
//      a SIGKILLed codex-bridge closes its stdin, which ends it;
//   3. the work profile's permissions reach thread/start (yolo: danger-full-access, never);
//   4. the production launcher (codex-mcp.sh) runs the app-server in the prepared Codex home
//      with the bridge model and reasoning effort.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { codexToolRequest } from "../src/tool-requests.mjs";

const root = resolve(import.meta.dirname, "..");
const temporary = await mkdtemp(join(tmpdir(), "codex-app-server-test-"));
const stateDirectory = join(temporary, "state");
const workspace = join(temporary, "workspace");
const sourceHome = join(temporary, "codex-source-home");
const codexHome = join(temporary, "codex-home");
await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
await mkdir(workspace, { recursive: true });
await mkdir(sourceHome, { recursive: true });
await writeFile(join(sourceHome, "config.toml"), 'model = "source-model"\nmodel_reasoning_effort = "low"\n');
await writeFile(join(workspace, "README.md"), "# app-server fixture\n");
for (const args of [
  ["init", "-q"],
  ["config", "user.email", "bridge@example.test"],
  ["config", "user.name", "Bridge Test"],
  ["config", "commit.gpgsign", "false"],
  ["remote", "add", "origin", "https://github.com/veliqon/app-server-fixture.git"],
  ["add", "README.md"],
  ["commit", "-qm", "fixture"],
]) {
  const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Unable to prepare the workspace fixture: ${result.stderr || result.stdout}`);
}
const fakeCodex = join(temporary, "codex");
await writeFile(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${resolve(root, "scripts/fixtures/fake-codex-long-turn.mjs")}" "$@"\n`);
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
  BRIDGE_SOURCE_CODEX_HOME: sourceHome,
  BRIDGE_CODEX_HOME: codexHome,
  CODEX_BRIDGE_CODEX_BIN: fakeCodex,
  CODEX_BRIDGE_TERMINATE_GRACE_MS: "500",
  CLAUDE_BIN: resolve(root, "scripts/fake-claude.mjs"),
  AGY_BIN: "/bin/echo",
};

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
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
const stopEvents = (records) => records.filter((entry) => ["interrupt", "eof", "SIGTERM"].includes(entry.event)).map((entry) => entry.event);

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

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`not ok - ${name}\n  ${String(error.stack || error.message).split("\n").slice(0, 6).join("\n  ")}`);
  }
}

try {
  await check("cancel_collaboration interrupts the running Codex turn before any signal and leaves no process", async () => {
    const recordFile = join(temporary, "cancel.records.jsonl");
    const argsFile = join(temporary, "cancel.requests.jsonl");
    const { client, transport } = bridgeClient("codex-app-server-cancel", {
      FAKE_CODEX_TURN_MS: "20000",
      FAKE_CODEX_PROGRESS_EVERY_MS: "300",
      FAKE_CODEX_RECORD_FILE: recordFile,
      FAKE_CODEX_ARGS_FILE: argsFile,
    }, "scripts/collaboration-bridge-mcp.sh");
    await client.connect(transport);
    try {
      const started = await client.callTool({
        name: "start_collaboration",
        arguments: { task: "Run one long Codex turn that will be cancelled", workspace, agents: ["codex"], mode: "review", maxTurns: 1, turnTimeoutSeconds: 120 },
      });
      assert.notEqual(started.isError, true, JSON.stringify(started.content));
      const id = started.structuredContent.id;
      await until(async () => (await jsonLines(argsFile)).some((entry) => entry.method === "turn/start"), 15_000, "turn/start");
      const running = await until(async () => {
        const view = (await client.callTool({ name: "get_collaboration", arguments: { collaborationId: id } })).structuredContent;
        return view.runtime?.activeCall?.phase === "provider_progress" ? view : null;
      }, 10_000, "an active provider call");
      const workerPid = running.workerPid;
      const fakePid = (await jsonLines(recordFile)).find((entry) => entry.event === "started").pid;
      const cancelStartedAt = Date.now();
      const cancelled = await client.callTool({ name: "cancel_collaboration", arguments: { collaborationId: id } });
      const cancelMs = Date.now() - cancelStartedAt;
      assert.notEqual(cancelled.isError, true, JSON.stringify(cancelled.content));
      assert.equal(cancelled.structuredContent.status, "cancelled");
      const records = await jsonLines(recordFile);
      assert.deepEqual(stopEvents(records), ["interrupt", "eof"], `stop sequence ${JSON.stringify(records)}`);
      assert.ok(!records.some((entry) => entry.event === "completed"));
      assert.equal(processAlive(fakePid), false, "the app-server outlived the cancel");
      assert.equal(processAlive(workerPid), false, "the worker outlived the cancel");
      assert.ok(cancelMs < 10_000, `cancel took ${cancelMs} ms`);
      const events = await jsonLines(join(stateDirectory, `${id}.jsonl`));
      const cancelEvent = events.find((event) => event.type === "cancelled");
      assert.equal(cancelEvent?.cooperativeStop?.signalled, true, JSON.stringify(cancelEvent));
      assert.equal(cancelEvent.cooperativeStop.drained, true, JSON.stringify(cancelEvent));
      assert.ok(!events.some((event) => event.type === "agent_unavailable"), "a cancel must not count as a provider failure");
      console.log(`  cancel: ${cancelMs} ms, cooperative stop drained after ${cancelEvent.cooperativeStop.waitedMs} ms, stop sequence ${stopEvents(records).join(" -> ")}`);
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("closing the MCP client interrupts the turn and ends the app-server", async () => {
    const recordFile = join(temporary, "close.records.jsonl");
    const { client, transport } = bridgeClient("codex-app-server-close", { FAKE_CODEX_TURN_MS: "20000", FAKE_CODEX_RECORD_FILE: recordFile });
    await client.connect(transport);
    const call = client.callTool({ name: "codex", arguments: { prompt: "wait", cwd: workspace } }, undefined, { timeout: 60_000 }).catch((error) => error);
    const started = await until(async () => (await jsonLines(recordFile)).find((entry) => entry.event === "started"), 10_000, "app-server start");
    await sleep(300);
    await client.close();
    await call;
    await until(async () => !processAlive(started.pid), 5_000, "app-server exit");
    assert.deepEqual(stopEvents(await jsonLines(recordFile)), ["interrupt", "eof"]);
  });

  await check("a SIGKILLed codex-bridge leaves no app-server behind (stdin EOF ends it)", async () => {
    const recordFile = join(temporary, "kill.records.jsonl");
    const { client, transport } = bridgeClient("codex-app-server-kill", { FAKE_CODEX_TURN_MS: "20000", FAKE_CODEX_RECORD_FILE: recordFile });
    await client.connect(transport);
    const call = client.callTool({ name: "codex", arguments: { prompt: "wait", cwd: workspace } }, undefined, { timeout: 60_000 }).catch((error) => error);
    const started = await until(async () => (await jsonLines(recordFile)).find((entry) => entry.event === "started"), 10_000, "app-server start");
    await sleep(300);
    process.kill(transport.pid, "SIGKILL");
    await call;
    await until(async () => !processAlive(started.pid), 5_000, "app-server exit after the bridge was killed");
    assert.deepEqual(stopEvents(await jsonLines(recordFile)), ["eof"]);
    await client.close().catch(() => {});
  });

  await check("work-profile permissions reach thread/start: yolo runs danger-full-access with approvals never", async () => {
    const argsFile = join(temporary, "yolo.requests.jsonl");
    const { client, transport } = bridgeClient("codex-app-server-yolo", { FAKE_CODEX_TURN_MS: "100", FAKE_CODEX_ARGS_FILE: argsFile });
    await client.connect(transport);
    try {
      for (const [profile, sandbox] of [["yolo", "danger-full-access"], ["standard", "workspace-write"]]) {
        const request = codexToolRequest({ prompt: `work ${profile}`, cwd: workspace, mode: "work", permissionProfile: profile, timeoutSeconds: 60 });
        const result = await client.callTool(request);
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        assert.equal(result.structuredContent.content, "FAKE_LONG_TURN_COMPLETE");
        const opened = (await jsonLines(argsFile)).filter((entry) => entry.method === "thread/start").at(-1);
        assert.equal(opened.params.sandbox, sandbox);
        assert.equal(opened.params.approvalPolicy, "never");
        assert.equal(opened.params.cwd, realpathSync(workspace));
      }
    } finally {
      await client.close().catch(() => {});
    }
  });

  await check("codex-mcp.sh runs the app-server in the prepared Codex home with the bridge model and effort", async () => {
    const recordFile = join(temporary, "home.records.jsonl");
    const { client, transport } = bridgeClient("codex-app-server-home", {
      FAKE_CODEX_TURN_MS: "100",
      FAKE_CODEX_RECORD_FILE: recordFile,
      BRIDGE_CODEX_MODEL: "bridge-model",
      BRIDGE_CODEX_REASONING_EFFORT: "medium",
    }, "scripts/codex-mcp.sh");
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "codex", arguments: { prompt: "home", cwd: workspace } });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      const started = (await jsonLines(recordFile)).find((entry) => entry.event === "started");
      assert.equal(started.codexHome, codexHome);
      assert.equal(started.bridgeActive, "1");
      const config = await readFile(join(codexHome, "config.toml"), "utf8");
      assert.match(config, /^model = "bridge-model"$/m);
      assert.match(config, /^model_reasoning_effort = "medium"$/m);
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
  console.log("Codex app-server adapter tests passed without invoking a model.");
}
