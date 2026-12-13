#!/usr/bin/env node
// Provider "local" (llm-serving local worker): turn plan, exit-code mapping, evidence, gpu-share outcomes, availability
// from gpu-lock status, the MCP adapter end to end with a fake worker, and the L1 executor lane (local alone, Claude on
// standby, failover on a definite local failure). No model, no GPU, no real gpu-lock.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_LOCAL_WORKER_MODEL,
  classifyLocalWorkerExit,
  gpuSubShareBlock,
  localWorkerArgs,
  localWorkerAvailabilityFromStatus,
  localWorkerContract,
  localWorkerTurnMessage,
  parseLocalWorkerStdout,
  planLocalWorkerTurn,
  sanitizeWorkerReport,
  verificationResultsFromEvents,
} from "../src/local-worker.mjs";
import { classifyProviderFailure, conversationRoster } from "../src/provider-failover.mjs";
import { FAILOVER_WRITER_AGENTS, KNOWN_AGENTS, WRITER_AGENTS, runConversation } from "../src/talk-protocol.mjs";
import { localWorkerToolRequest } from "../src/tool-requests.mjs";
import { verificationCommandReentersProviderPool } from "../src/provider-concurrency.mjs";

// ---- roster constants
assert.ok(KNOWN_AGENTS.includes("local"));
assert.ok(WRITER_AGENTS.includes("local"));
assert.ok(!FAILOVER_WRITER_AGENTS.includes("local"), "the local worker is never a replacement writer");
assert.equal(DEFAULT_LOCAL_WORKER_MODEL, "qwen4-35b-a3b");

// ---- turn plan: worker hard timeout = turnTimeoutSeconds - 60 s, clamped to 30 s .. 60 min; GPU wait only from spare
assert.deepEqual(planLocalWorkerTurn({ turnTimeoutSeconds: 600 }), { turnTimeoutSeconds: 600, harnessTimeoutSeconds: 540, waitSeconds: 0, clamped: false });
assert.deepEqual(planLocalWorkerTurn({ turnTimeoutSeconds: 60 }), { turnTimeoutSeconds: 60, harnessTimeoutSeconds: 30, waitSeconds: 0, clamped: false });
assert.deepEqual(planLocalWorkerTurn({ turnTimeoutSeconds: 3700 }), { turnTimeoutSeconds: 3700, harnessTimeoutSeconds: 3600, waitSeconds: 0, clamped: true });
assert.deepEqual(planLocalWorkerTurn({ turnTimeoutSeconds: 7200 }), { turnTimeoutSeconds: 7200, harnessTimeoutSeconds: 3600, waitSeconds: 3540, clamped: true });

// ---- command line
const plan = planLocalWorkerTurn({ turnTimeoutSeconds: 7200 });
assert.deepEqual(
  localWorkerArgs({ cwd: "/w", model: "qwen4-35b-a3b", plan, taskFile: "/t/task.md", label: "bridge work", readOnly: true }),
  ["--cwd", "/w", "--model", "qwen4-35b-a3b", "--harness", "claude", "--timeout", "3600s", "--wait-max", "3540", "--read-only", "--resident-only", "--exit-with-parent", "--label", "bridge_work", "--task-file", "/t/task.md"],
);
assert.throws(() => localWorkerArgs({ cwd: "/w", model: "a b", plan, taskFile: "/t" }), /Invalid local worker model id/);
assert.deepEqual(localWorkerToolRequest({ prompt: "p", cwd: "/w", mode: "work", model: "m", timeoutSeconds: 900, verificationCommands: ["npm test"] }),
  { name: "ask_local_worker", arguments: { prompt: "p", cwd: "/w", mode: "work", timeoutSeconds: 900, model: "m", verificationCommands: ["npm test"] } });
assert.equal(localWorkerToolRequest({ prompt: "p", mode: "review", verificationCommands: ["npm test"] }).arguments.verificationCommands, undefined);
assert.ok(verificationCommandReentersProviderPool("~/llm-serving/platform/agent-bridge/local-worker/run --cwd . -- x", "local"));
assert.ok(!verificationCommandReentersProviderPool("npm test", "local"));

// ---- exit codes -> bridge outcomes (and the broker's own classification of the reason text)
const p600 = planLocalWorkerTurn({ turnTimeoutSeconds: 600 });
assert.deepEqual(classifyLocalWorkerExit({ code: 0, plan: p600 }), { ok: true });
const busy = classifyLocalWorkerExit({ code: 75, summary: { status: "busy", reason: "GPU busy: waiting: someone" }, plan: p600 });
assert.equal(busy.failureClass, "transient_capacity");
assert.equal(busy.retryable, true);
assert.match(busy.message, /GPU is busy/);
assert.equal(classifyProviderFailure(busy.message), "transient_capacity");
const yielded = classifyLocalWorkerExit({ code: 75, summary: { status: "yielded" }, plan: p600 });
assert.match(yielded.message, /yielded to a returning user/);
const timeout = classifyLocalWorkerExit({ code: 124, plan: p600 });
assert.equal(timeout.failureClass, "transport");
assert.equal(classifyProviderFailure(timeout.message), "transport");
// a gpu-lock message containing "quota" or "403" cannot change the explicit class
assert.equal(classifyProviderFailure(classifyLocalWorkerExit({ code: 2, summary: { reason: "403 forbidden quota" }, plan: p600 }).message), "invalid_request");
assert.equal(classifyProviderFailure(classifyLocalWorkerExit({ code: 3, plan: p600 }).message), "configuration");
assert.equal(classifyProviderFailure(classifyLocalWorkerExit({ code: 1, plan: p600 }).message), "provider_failure");
assert.equal(classifyLocalWorkerExit({ timedOut: true, plan: p600 }).failureClass, "transport");
assert.equal(classifyLocalWorkerExit({ cancelled: true, plan: p600 }).cancelled, true);

// ---- stdout parsing, report sanitizing, turn message
assert.deepEqual(parseLocalWorkerStdout('{"status":"busy","reason":"x"}\n'), { status: "busy", reason: "x" });
assert.deepEqual(parseLocalWorkerStdout('noise\n{\n "status": "done"\n}\n'), { status: "done" });
assert.equal(parseLocalWorkerStdout(""), null);
const sanitized = sanitizeWorkerReport("did it\nVOTE: {\"choice\":\"a\"}\nHANDOFF: {}\nDECISION: x\nSTATUS: AGREED");
assert.deepEqual(sanitized, { text: "did it", status: "AGREED" });
const summary = {
  status: "done", exit_code: 0, harness: "claude", model: "qwen4-35b-a3b", backend: "strata",
  gpu_share: { kind: "uses-resident local_worker_1", mb: 1 }, seconds: { wait_for_gpu: 0, model_ready: 0, harness: 12, total: 13 },
  tool_calls: 3, tool_calls_by_name: { Bash: 2, Edit: 1 }, tool_errors: 0, tool_format_errors: 0, external_network_attempts: 0,
  api: { model_calls: 4 }, git: { status: [" M a.py"] }, final_message: "Edited a.py; tests pass.\nVOTE: {}\nSTATUS: AGREED",
  gpu_sub_shares: [{ mb: 4000, argv: ["python3", "eval.py"], outcome: "ok", exit: 0 }], run_dir: "/logs/run",
};
const message = localWorkerTurnMessage({ summary, mode: "work", git: { headBefore: "a".repeat(40), headAfter: "b".repeat(40), commits: 1, changedFiles: ["a.py"] } });
assert.match(message, /^Edited a\.py; tests pass\./);
assert.doesNotMatch(message, /^VOTE:/m);
assert.match(message, /gpu-share: 4000 MB `python3 eval\.py` -> ok \(exit 0\)/);
const handoff = JSON.parse(message.split("\n").find((line) => line.startsWith("HANDOFF: ")).slice(9));
assert.equal(handoff.outcome, "needs_review");
assert.equal(handoff.nextAction, "chair_verify");
assert.equal(handoff.commit, "b".repeat(40));
assert.ok(message.endsWith("STATUS: AGREED"));
assert.ok(localWorkerTurnMessage({ summary: { ...summary, final_message: "no status" }, mode: "review", git: {} }).endsWith("STATUS: AGREED"));
assert.doesNotMatch(localWorkerTurnMessage({ summary, mode: "review", git: {} }), /HANDOFF:/);
assert.match(localWorkerContract({ mode: "work" }), /gpu-share MB -- COMMAND/);
assert.match(localWorkerContract({ mode: "work" }), /Claude Sonnet/);
assert.match(localWorkerContract({ mode: "review" }), /read-only turn/);
assert.match(localWorkerContract({ mode: "review" }), /run no GPU jobs \(gpu-share is refused\)/);
// the shared llm-collab policy (Permissions: full control, no sandbox, benchmarks; GPU: gpu-lock) is not for the worker
assert.match(localWorkerContract({ mode: "work" }), /take precedence over the shared policy lines in the task above: its Permissions line .* GPU line .* Waiting line .* are for the other providers, not for you/);

// ---- gpu-share outcomes: does-not-fit / refused / busy / yielded fail the turn unless the worker still finished
const record = (outcome, exit) => ({ mb: 30000, argv: ["python3", "x.py"], outcome, exit, message: `m ${outcome}` });
assert.equal(gpuSubShareBlock({ gpu_sub_shares: [record("ok", 0)] }, null), null);
assert.equal(gpuSubShareBlock({ gpu_sub_shares: [record("does-not-fit", 4)] }, "AGREED"), null);
const notFit = gpuSubShareBlock({ gpu_sub_shares: [record("ok", 0), record("does-not-fit", 4)] }, "NEEDS_USER");
assert.equal(notFit.failureClass, "policy");
assert.match(notFit.message, /Use Claude Sonnet/);
assert.equal(classifyProviderFailure(notFit.message), "policy");
assert.equal(gpuSubShareBlock({ gpu_sub_shares: [record("refused", 2)] }, null).failureClass, "policy");
assert.equal(classifyProviderFailure(gpuSubShareBlock({ gpu_sub_shares: [record("busy", 75)] }, null).message), "transient_capacity");
assert.equal(gpuSubShareBlock({ gpu_sub_shares: [record("yielded", 75)] }, null).failureClass, "transient_capacity");
assert.equal(gpuSubShareBlock({ gpu_sub_shares: [record("job-failed", 1)] }, null), null);

// ---- availability from `gpu-lock status`
const free = "free (0 of 82032 MB reserved)\nqueue:\nresident: qwen4-35b-a3b 51000 MB; shared shares beside them at most 31000 MB in all while users are around (pool 82032 MB)\nllama-swap: placeholders 0 MB held; other models 51000 MB [qwen4-35b-a3b:ready]\n";
assert.deepEqual(localWorkerAvailabilityFromStatus(free), { available: true, reasons: [], holders: [], poolMb: 82032 });
const shared = "reserved 4001 of 82032 MB; holders:\n  a: 4000 MB, since x, agent 1 (idle 3s)\n  local_worker_9: 1 MB (via llama-swap), since x\nqueue:\nllama-swap: placeholders 4000 MB held\n";
assert.equal(localWorkerAvailabilityFromStatus(shared).available, true);
const exclusive = "reserved 82032 of 82032 MB; holders:\n  bench: 82032 MB, since x, agent 1 (idle 3s)\nqueue:\nllama-swap: paused for the holders\n";
assert.deepEqual(localWorkerAvailabilityFromStatus(exclusive).reasons, ["exclusive gpu-lock share held by bench", "llama-swap is paused"]);
const queued = "reserved 1 of 82032 MB; holders:\n  local_worker_2: 1 MB (via llama-swap), since x\nqueue: apply=82032MB(waiting 12s)\nllama-swap: placeholders 0 MB held\n";
assert.deepEqual(localWorkerAvailabilityFromStatus(queued).reasons, ["exclusive gpu-lock request queued by apply"]);
assert.equal(localWorkerAvailabilityFromStatus("garbage").available, false);

// ---- verification runs recorded from the harness events (Claude Code stream-json)
const events = [
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "python3 -m pytest -q" } }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "3 passed" }] } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "x" }] } }),
];
const verification = verificationResultsFromEvents(events, { harness: "claude", verificationCommands: ["python3 -m pytest -q"] });
assert.equal(verification.length, 1);
assert.equal(verification[0].exitCode, 0);
assert.equal(verification[0].outputSummary, "3 passed");

// ---- L1 executor lane roster
assert.deepEqual(conversationRoster({ mode: "work", localExecutorLane: true, availableAgents: ["local", "claude"], writer: "local", failoverWriters: FAILOVER_WRITER_AGENTS }),
  { conversationAgents: ["local"], standbyAgents: ["claude"] });
assert.deepEqual(conversationRoster({ mode: "work", localExecutorLane: true, availableAgents: ["claude"], writer: "claude", failoverWriters: FAILOVER_WRITER_AGENTS }),
  { conversationAgents: ["claude"], standbyAgents: [] }, "local unavailable at preflight: the standby writer works alone");
assert.deepEqual(conversationRoster({ mode: "work", localExecutorLane: true, providerFailover: { enabled: false }, availableAgents: ["local", "claude"], writer: "local", failoverWriters: FAILOVER_WRITER_AGENTS }),
  { conversationAgents: ["local", "claude"], standbyAgents: [] });
assert.deepEqual(conversationRoster({ mode: "work", availableAgents: ["claude", "codex"], writer: "claude", failoverWriters: FAILOVER_WRITER_AGENTS }),
  { conversationAgents: ["claude", "codex"], standbyAgents: [] });
assert.deepEqual(conversationRoster({ mode: "review", localExecutorLane: true, availableAgents: ["local", "claude"], writer: null, failoverWriters: FAILOVER_WRITER_AGENTS }),
  { conversationAgents: ["local", "claude"], standbyAgents: [] });

// the lane in a conversation: a definite local failure hands the writer role to the standby Claude
{
  const calls = [];
  const outcome = await runConversation({
    task: "edit a.py",
    agents: ["local"],
    standbyAgents: ["claude"],
    startAgent: "local",
    mode: "work",
    writer: "local",
    maxTurns: 3,
    send: async ({ agent, mode }) => {
      calls.push([agent, mode]);
      if (agent === "local") throw new Error(notFit.message);
      return { message: "Done.\nSTATUS: AGREED", sessionId: "s1" };
    },
  });
  assert.deepEqual(calls, [["local", "work"], ["claude", "work"]]);
  assert.equal(outcome.reason, "agreed");
  assert.equal(outcome.state.writer, "claude");
  assert.match(outcome.state.unavailableAgents.local, /Use Claude Sonnet/);
}

// ---- the MCP adapter end to end with a fake worker (one scenario per exit code) and a fake gpu-lock
const root = realpathSync(await mkdtemp(join(tmpdir(), "local-worker-test-")));
try {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@l", "commit", "-q", "--allow-empty", "-m", "init"]);
  const argsLog = join(root, "args.json");
  const fakeRun = join(root, "run");
  await writeFile(fakeRun, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const task = fs.readFileSync(at("--task-file"), "utf8");
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, task }));
const mode = (task.match(/SCENARIO=(\\w+)/) || [])[1];
const base = { exit_code: 0, harness: "claude", model: at("--model"), backend: "strata", gpu_share: { kind: "uses-resident local_worker_1", mb: 1 },
  seconds: { wait_for_gpu: 0, model_ready: 0, harness: 1, total: 1 }, tool_calls: 1, tool_calls_by_name: { Bash: 1 }, tool_errors: 0,
  tool_format_errors: 0, external_network_attempts: 0, api: { model_calls: 1 }, run_dir: "", git: { status: [] } };
const out = (obj, code) => { console.log(JSON.stringify(obj, null, 1)); process.exit(code); };
process.stderr.write("[local-worker 12:00:00] starting claude\\n");
if (mode === "ok") {
  if (!args.includes("--read-only")) {
  fs.writeFileSync(at("--cwd") + "/a.txt", "x\\n");
  require("node:child_process").execFileSync("git", ["-C", at("--cwd"), "-c", "user.name=w", "-c", "user.email=w@l", "add", "a.txt"]);
  require("node:child_process").execFileSync("git", ["-C", at("--cwd"), "-c", "user.name=w", "-c", "user.email=w@l", "commit", "-qm", "worker"]);
  }
  out({ ...base, status: "done", final_message: "Added a.txt.\\nSTATUS: AGREED" }, 0);
}
if (mode === "notfit") out({ ...base, status: "done", final_message: "gpu-share exited 4.\\nSTATUS: NEEDS_USER",
  gpu_sub_shares: [{ mb: 40000, argv: ["python3", "big.py"], outcome: "does-not-fit", exit: 4, message: "does not fit" }] }, 0);
if (mode === "busy") { console.log(JSON.stringify({ status: "busy", reason: "GPU busy: waiting: bench=82032" })); process.exit(75); }
if (mode === "yield") out({ ...base, status: "yielded", exit_code: 75 }, 75);
if (mode === "timeout") out({ ...base, status: "timeout", exit_code: 124 }, 124);
if (mode === "usage") { process.stderr.write("local-worker: unknown model 'x'\\n"); process.exit(2); }
if (mode === "setup") out({ ...base, status: "model-error", exit_code: 3 }, 3);
if (mode === "harness") out({ ...base, status: "harness-error", exit_code: 1 }, 1);
if (mode === "hang") setTimeout(() => {}, 600000);
// a run that needs time to stop (its cleanup releases the GPU share and logs to stderr, like local-worker/run)
if (["slowstop", "slowstop3", "stubborn"].includes(mode)) {
  const name = (task.match(/MARK=(\\w+)/) || [])[1] || mode;
  const mark = (line) => fs.appendFileSync(${JSON.stringify(root)} + "/" + name + ".log", line + "\\n");
  fs.writeFileSync(${JSON.stringify(root)} + "/" + name + ".pid", String(process.pid));
  process.stderr.on("error", () => {});
  process.on("SIGTERM", () => {
    mark("term");
    if (mode === "stubborn") return;
    setTimeout(() => {
      process.stderr.write("[local-worker 12:00:01] released the share\\n", (error) => {
        mark(error ? "stderr-error" : "stderr-ok");
        mark("released");
        process.exit(143);
      });
    }, mode === "slowstop3" ? 3000 : 1500);
  });
  mark("started");
  setInterval(() => {}, 1000);
}
if (mode === "orphan") {
  // a descendant that inherited stdout and outlives run (like a sleeping heartbeat loop) must not hold the turn
  const child = require("node:child_process").spawn("sleep", ["600"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
  fs.writeFileSync(${JSON.stringify(join(root, "orphan.pid"))}, String(child.pid));
  child.unref();
  out({ ...base, status: "done", final_message: "Nothing to change.\\nSTATUS: AGREED" }, 0);
}
`);
  await chmod(fakeRun, 0o755);
  const statusFile = join(root, "status.txt");
  const fakeLock = join(root, "gpu-lock");
  await writeFile(fakeLock, `#!/bin/sh\n[ "$1" = status ] && cat ${JSON.stringify(statusFile)}\n[ "$1" = release ] && echo "$2" >> ${JSON.stringify(join(root, "releases.txt"))}\nexit 0\n`);
  await chmod(fakeLock, 0o755);
  await writeFile(statusFile, free);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../src/local-worker-bridge.mjs", import.meta.url).pathname],
    env: { ...process.env, LOCAL_WORKER_RUN: fakeRun, LOCAL_WORKER_GPU_LOCK: fakeLock, BRIDGE_WORKSPACE_ROOT: root, LOCAL_WORKER_BRIDGE_STOP_GRACE_MS: "500" },
    stderr: "pipe",
  });
  const client = new Client({ name: "local-worker-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    let status = await client.callTool({ name: "get_local_worker_status", arguments: {} });
    assert.equal(status.isError, undefined);
    await writeFile(statusFile, exclusive);
    status = await client.callTool({ name: "get_local_worker_status", arguments: {} });
    assert.equal(status.isError, true);
    assert.equal(classifyProviderFailure(status.content[0].text), "transient_capacity");
    await writeFile(statusFile, free);

    const ask = (scenario, extra = {}) => client.callTool({ name: "ask_local_worker", arguments: {
      prompt: `Do the checklist. SCENARIO=${scenario}`, cwd: repo, mode: "work", timeoutSeconds: 600, ...extra,
    } }, undefined, { timeout: 60_000 });
    const ok = await ask("ok", { model: "qwen4-35b-a3b-uncensored" });
    assert.equal(ok.isError, false, ok.content?.[0]?.text);
    const sent = JSON.parse(await readFile(argsLog, "utf8"));
    assert.deepEqual(sent.args.slice(0, 8), ["--cwd", repo, "--model", "qwen4-35b-a3b-uncensored", "--harness", "claude", "--timeout", "540s"]);
    assert.ok(!sent.args.includes("--wait-max") && !sent.args.includes("--read-only"));
    assert.ok(sent.args.includes("--resident-only") && sent.args.includes("--exit-with-parent"));
    assert.match(sent.task, /Local worker contract/);
    assert.match(ok.content[0].text, /^Added a\.txt\./);
    assert.match(ok.content[0].text, /1 new commit\); changed files: a\.txt/);
    assert.equal(ok.structuredContent.localWorker.gitEvidence.commits, 1);
    assert.equal(ok.structuredContent.modelRouting.model, "qwen4-35b-a3b-uncensored");

    const review = await ask("ok", { mode: "review", timeoutSeconds: 7200 });
    const reviewArgs = JSON.parse(await readFile(argsLog, "utf8")).args;
    assert.ok(reviewArgs.includes("--read-only"));
    assert.equal(reviewArgs[reviewArgs.indexOf("--wait-max") + 1], "3540");
    assert.equal(review.isError, false);

    const expectations = {
      notfit: "policy", busy: "transient_capacity", yield: "transient_capacity", timeout: "transport",
      usage: "invalid_request", setup: "configuration", harness: "provider_failure",
    };
    for (const [scenario, failureClass] of Object.entries(expectations)) {
      const result = await ask(scenario);
      assert.equal(result.isError, true, scenario);
      assert.equal(result.structuredContent.failureClass, failureClass, scenario);
      assert.equal(classifyProviderFailure(result.content[0].text), failureClass, scenario);
    }
    const orphanStart = Date.now();
    const orphan = await ask("orphan");
    const orphanPid = Number(await readFile(join(root, "orphan.pid"), "utf8"));
    try { process.kill(orphanPid, "SIGTERM"); } catch {}
    assert.equal(orphan.isError, false, orphan.content?.[0]?.text);
    assert.ok(Date.now() - orphanStart < 15_000, `orphan holding stdout delayed the turn ${Date.now() - orphanStart} ms`);
    const hang = await ask("hang", { timeoutSeconds: 30 });
    assert.equal(hang.isError, true);
    assert.match(hang.content[0].text, /timed out after the 30 s turn limit/);
  } finally {
    await client.close();
  }

  // ---- stopping: cancel, client close, SIGTERM to the adapter. The run must get SIGTERM, the adapter must keep its
  // pipes open until the run has finished its cleanup (released the share, logged), and nothing may be left running.
  const adapterPath = new URL("../src/local-worker-bridge.mjs", import.meta.url).pathname;
  const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async (predicate, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await predicate()) return true;
    return false;
  };
  const marks = async (name) => (await readFile(join(root, `${name}.log`), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const startAdapter = async (graceMs) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [adapterPath],
      env: { ...process.env, LOCAL_WORKER_RUN: fakeRun, LOCAL_WORKER_GPU_LOCK: fakeLock, BRIDGE_WORKSPACE_ROOT: root, LOCAL_WORKER_BRIDGE_STOP_GRACE_MS: String(graceMs) },
      stderr: "pipe",
    });
    const stopClient = new Client({ name: "local-worker-stop-test", version: "1.0.0" });
    await stopClient.connect(transport);
    return { stopClient, transport };
  };
  const startTurn = async (stopClient, scenario, name, signal) => {
    const pending = stopClient.callTool({ name: "ask_local_worker", arguments: {
      prompt: `Do the checklist. SCENARIO=${scenario} MARK=${name}`, cwd: repo, mode: "work", timeoutSeconds: 600,
    } }, undefined, { timeout: 60_000, ...(signal ? { signal } : {}) }).catch((error) => error);
    const started = await waitFor(async () => (await marks(name)).includes("started"), 10_000);
    assert.ok(started, `${name}: the run started`);
    return { pending, pid: Number(await readFile(join(root, `${name}.pid`), "utf8")) };
  };

  // cancel, then close at once (collaboration-worker: abort the call, then pool.close()); the run's cleanup takes 3 s,
  // longer than the 2 s the MCP client waits before SIGTERM to the adapter: the adapter keeps waiting
  {
    const { stopClient, transport } = await startAdapter(10_000);
    const adapterPid = transport.pid;
    const controller = new AbortController();
    const { pid } = await startTurn(stopClient, "slowstop3", "abortclose", controller.signal);
    controller.abort(new Error("cancel_collaboration"));
    await stopClient.close();
    assert.ok(await waitFor(() => !alive(pid), 10_000), "abort + close: the run exited");
    assert.deepEqual(await marks("abortclose"), ["started", "term", "stderr-ok", "released"], "abort + close: the run got SIGTERM and finished its cleanup with its stderr still open");
    assert.ok(await waitFor(() => !alive(adapterPid), 5_000), "abort + close: the adapter exited");
  }
  // close() alone (no cancellation first)
  {
    const { stopClient, transport } = await startAdapter(10_000);
    const adapterPid = transport.pid;
    const { pid, pending } = await startTurn(stopClient, "slowstop", "close", null);
    await stopClient.close();
    await pending;
    assert.ok(await waitFor(() => !alive(pid), 10_000), "close: the run exited");
    assert.deepEqual(await marks("close"), ["started", "term", "stderr-ok", "released"]);
    assert.ok(await waitFor(() => !alive(adapterPid), 5_000), "close: the adapter exited");
  }
  // SIGTERM to the adapter process (e.g. the broker reaping its worker tree)
  {
    const { stopClient, transport } = await startAdapter(10_000);
    const adapterPid = transport.pid;
    const { pid } = await startTurn(stopClient, "slowstop", "sigterm", null);
    process.kill(adapterPid, "SIGTERM");
    assert.ok(await waitFor(() => !alive(pid), 10_000), "SIGTERM: the run exited");
    assert.ok(await waitFor(() => !alive(adapterPid), 10_000), "SIGTERM: the adapter exited after the run");
    assert.deepEqual(await marks("sigterm"), ["started", "term", "stderr-ok", "released"]);
    await stopClient.close().catch(() => {});
  }
  // a run that ignores SIGTERM: after the grace the adapter kills its process group and releases its share itself
  {
    const { stopClient } = await startAdapter(500);
    const controller = new AbortController();
    const { pid } = await startTurn(stopClient, "stubborn", "stubborn", controller.signal);
    controller.abort(new Error("cancel_collaboration"));
    assert.ok(await waitFor(() => !alive(pid), 10_000), "stubborn: killed after the grace");
    assert.ok(await waitFor(async () => (await readFile(join(root, "releases.txt"), "utf8").catch(() => "")).includes(`local_worker_${pid}`), 5_000), "stubborn: the adapter released local_worker_<pid>");
    await stopClient.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log("local worker tests passed");
