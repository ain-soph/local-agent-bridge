#!/usr/bin/env node
// MCP adapter for the llm-serving local worker (provider "local"). One ask_local_worker call runs
// local-worker/run once: the turn prompt goes in a task file, --cwd is the collaboration's
// workspace (the writer checkout in work mode), the turn limit is split by planLocalWorkerTurn,
// and the worker's JSON summary becomes the turn's evidence. See src/local-worker.mjs.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  DEFAULT_LOCAL_WORKER_MODEL,
  LOCAL_WORKER_HARNESSES,
  classifyLocalWorkerExit,
  compactLocalWorkerSummary,
  failureTag,
  gpuSubShareBlock,
  localWorkerArgs,
  localWorkerAvailabilityFromStatus,
  localWorkerContract,
  localWorkerGpuLockPath,
  localWorkerRunPath,
  localWorkerTurnMessage,
  parseLocalWorkerStdout,
  planLocalWorkerTurn,
  sanitizeWorkerReport,
  verificationResultsFromEvents,
} from "./local-worker.mjs";

const WORKSPACE_ROOT = realpathSync(process.env.BRIDGE_WORKSPACE_ROOT || process.env.BRIDGE_ROOT || process.cwd());
// How long the run may take to stop after SIGTERM before the bridge kills its process group and releases its
// gpu-lock share itself. run's trap stops the harness group (TERM, up to 3 s, KILL), the gpu-share broker and the
// proxies, unloads a model it loaded (curl -m 60; never with --resident-only, which the bridge always passes), releases
// the share and writes the summary: seconds normally, 90 s covers the worst case.
const STOP_GRACE_MS = Number(process.env.LOCAL_WORKER_BRIDGE_STOP_GRACE_MS) > 0
  ? Number(process.env.LOCAL_WORKER_BRIDGE_STOP_GRACE_MS)
  : 90_000;
// After run exits, how long its stdout may still drain before the turn ends anyway (a stray descendant holding the pipe).
const EXIT_DRAIN_MS = Number(process.env.LOCAL_WORKER_BRIDGE_EXIT_DRAIN_MS) > 0 ? Number(process.env.LOCAL_WORKER_BRIDGE_EXIT_DRAIN_MS) : 2000;

// Runs in flight. When the adapter itself is told to stop (SIGTERM / SIGINT / SIGHUP, or its stdin closes: the MCP
// client's close() ends stdin, then SIGTERM after 2 s, SIGKILL after 4 s), every run is stopped first and the adapter
// waits for it to exit, so no harness keeps writing a checkout that a standby writer may take over and no gpu-lock
// share is left behind. run also gets --exit-with-parent: if the adapter is killed outright, run stops on its own
// within ~2 s, and it ignores SIGPIPE, so the closed pipes cannot kill it before it has released its share.
const activeRuns = new Set();
let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  const runs = [...activeRuns];
  for (const run of runs) run.stop(reason);
  if (runs.length) {
    const limit = new Promise((resolveLimit) => setTimeout(resolveLimit, STOP_GRACE_MS + 5_000));
    await Promise.race([Promise.allSettled(runs.map((run) => run.exited)), limit]);
  }
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { shutdown(signal); });
// A response written after the client went away must not crash the adapter while it waits for a run.
process.stdout.on("error", () => {});

function releaseShare(pid, environment = process.env) {
  // run's lock name is local_worker_<its pid> (local-worker/run); releasing a share that is not held is a no-op
  spawnSync(localWorkerGpuLockPath(environment), ["release", `local_worker_${pid}`], { stdio: "ignore", timeout: 15_000, env: environment });
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return result.status === 0 ? result.stdout.trim() : null;
}

function headOf(cwd) {
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  return /^[0-9a-f]{40}$/i.test(sha || "") ? sha : null;
}

function gitEvidence(cwd, headBefore, summary) {
  const headAfter = headOf(cwd);
  let commits = 0;
  const changed = new Set();
  if (headBefore && headAfter && headBefore !== headAfter) {
    commits = Number(git(cwd, ["rev-list", "--count", `${headBefore}..${headAfter}`]) || 0);
    for (const file of (git(cwd, ["diff", "--name-only", headBefore, headAfter]) || "").split("\n")) if (file) changed.add(file);
  }
  for (const line of summary?.git?.status || []) {
    const file = String(line).slice(3).split(" -> ").pop();
    if (file) changed.add(file);
  }
  return { headBefore, headAfter, commits, changedFiles: [...changed] };
}

export function localWorkerStatus({ environment = process.env, timeoutMs = 5_000 } = {}) {
  const runPath = localWorkerRunPath(environment);
  try { accessSync(runPath, constants.X_OK); } catch {
    return { available: false, failureClass: "configuration", reasons: [`local worker entry point not found or not executable: ${runPath}`], runPath };
  }
  const gpuLock = localWorkerGpuLockPath(environment);
  const status = spawnSync(gpuLock, ["status"], { encoding: "utf8", timeout: timeoutMs, env: environment });
  if (status.error || status.status !== 0) {
    return { available: false, failureClass: "configuration", reasons: [`gpu-lock status failed: ${status.error?.message || `exit ${status.status}`}`], runPath };
  }
  const parsed = localWorkerAvailabilityFromStatus(status.stdout);
  return { ...parsed, failureClass: parsed.available ? null : "transient_capacity", runPath, gpuLock };
}

async function runLocalWorker(input, extra) {
  const token = extra?._meta?.progressToken;
  let progress = 0;
  const notify = async (message) => {
    if (token === undefined) return;
    progress += 1;
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress, message },
    }).catch(() => {});
  };
  const cwd = realpathSync(resolve(WORKSPACE_ROOT, input.cwd || "."));
  const plan = planLocalWorkerTurn({ turnTimeoutSeconds: input.timeoutSeconds });
  const model = input.model || process.env.LOCAL_WORKER_MODEL || DEFAULT_LOCAL_WORKER_MODEL;
  const harness = input.harness || process.env.LOCAL_WORKER_HARNESS || "claude";
  const scratch = mkdtempSync(join(tmpdir(), "local-worker-turn-"));
  const taskFile = join(scratch, "task.md");
  writeFileSync(taskFile, `${input.prompt}\n${localWorkerContract({ mode: input.mode })}\n`, { mode: 0o600 });
  const args = localWorkerArgs({
    cwd, model, harness, plan, taskFile,
    label: input.label || `bridge-${input.mode}`,
    readOnly: input.mode !== "work",
  });
  const headBefore = headOf(cwd);
  const runPath = localWorkerRunPath();
  const started = Date.now();
  await notify(`Starting the local worker (${model}, ${harness} harness, ${plan.harnessTimeoutSeconds} s limit${plan.waitSeconds ? `, waits up to ${plan.waitSeconds} s for the GPU` : ", no GPU wait"}).`);

  const child = spawn(runPath, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: process.env });
  let stdout = "";
  let stderrTail = "";
  let timedOut = false;
  let cancelled = false;
  let killTimer = null;
  let exitedAlready = false;
  let termSent = false;
  const stop = () => {
    if (exitedAlready || termSent) return;
    // once: run's cleanup must not be interrupted by a second signal (cancel, then the adapter's own shutdown)
    termSent = true;
    try { process.kill(child.pid, "SIGTERM"); } catch {}
    // not unref'd: the adapter stays up until the run has gone (or this fallback has killed it)
    killTimer ??= setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      if (child.pid) releaseShare(child.pid);
    }, STOP_GRACE_MS);
  };
  let markExited;
  const entry = { stop: (reason) => { cancelled = true; stderrTail += `\nlocal-worker-bridge: stopping the run (${reason})`; stop(); }, exited: new Promise((resolveExited) => { markExited = resolveExited; }) };
  child.on("exit", () => { exitedAlready = true; markExited(); });
  child.on("error", () => { exitedAlready = true; markExited(); });
  activeRuns.add(entry);
  if (shuttingDown) entry.stop("the adapter is shutting down");
  child.stdout.on("data", (chunk) => { stdout += chunk; if (stdout.length > 4_194_304) stdout = stdout.slice(-4_194_304); });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    stderrTail = (stderrTail + text).slice(-4000);
    for (const line of text.split("\n")) {
      const match = line.match(/^\[local-worker [0-9:]+\] (.+)$/);
      if (match) notify(`Local worker: ${match[1].slice(0, 300)}`).catch(() => {});
    }
  });
  const deadline = setTimeout(() => { timedOut = true; stop(); }, plan.turnTimeoutSeconds * 1000);
  deadline.unref?.();
  const onAbort = () => { cancelled = true; stop(); };
  extra?.signal?.addEventListener?.("abort", onAbort, { once: true });
  const heartbeat = setInterval(() => {
    notify(`The local worker is still running (${Math.round((Date.now() - started) / 1000)} s).`).catch(() => {});
  }, 30_000);
  heartbeat.unref?.();

  let code;
  let signal;
  try {
    [code, signal] = await new Promise((resolveExit) => {
      child.on("error", (error) => { stderrTail += `\n${error.message}`; resolveExit([127, null]); });
      child.on("close", (exitCode, exitSignal) => resolveExit([exitCode, exitSignal]));
      // run's own exit ends the turn: a stray descendant that inherited stdout (e.g. a sleeping heartbeat loop) must not
      // hold the turn until it ends. stdout is drained for a short grace after exit (the JSON summary is printed last).
      child.on("exit", (exitCode, exitSignal) => {
        const timer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          resolveExit([exitCode, exitSignal]);
        }, EXIT_DRAIN_MS);
        timer.unref?.();
      });
    });
  } finally {
    activeRuns.delete(entry);
    clearTimeout(deadline);
    clearInterval(heartbeat);
    if (killTimer) clearTimeout(killTimer);
    extra?.signal?.removeEventListener?.("abort", onAbort);
    rmSync(scratch, { recursive: true, force: true });
  }

  const summary = parseLocalWorkerStdout(stdout);
  const outcome = classifyLocalWorkerExit({ code, signal, summary, stderrTail, plan, timedOut, cancelled });
  const modelRouting = { requestedModel: input.model || null, model: summary?.model || model, fallbackUsed: false, attemptedModels: [model], fallbackModels: [], fallbackManagedBy: null };
  if (!outcome.ok) {
    return {
      content: [{ type: "text", text: outcome.message }],
      structuredContent: {
        isError: true,
        failureClass: outcome.failureClass,
        retryable: outcome.retryable === true,
        exitCode: code ?? null,
        localWorker: compactLocalWorkerSummary(summary, { plan, harness, stderrTail: stderrTail.slice(-1500) }),
        modelRouting,
      },
      isError: true,
    };
  }
  const gitState = gitEvidence(cwd, headBefore, summary);
  const blocked = gpuSubShareBlock(summary, sanitizeWorkerReport(summary?.final_message || "").status);
  if (blocked) {
    return {
      content: [{ type: "text", text: blocked.message }],
      structuredContent: {
        isError: true,
        failureClass: blocked.failureClass,
        retryable: blocked.failureClass === "transient_capacity",
        exitCode: code ?? null,
        localWorker: compactLocalWorkerSummary(summary, { plan, harness, gitEvidence: gitState }),
        modelRouting,
      },
      isError: true,
    };
  }
  let eventLines = [];
  if (input.verificationCommands?.length && summary?.run_dir) {
    try { eventLines = readFileSync(join(summary.run_dir, "events.jsonl"), "utf8").split("\n"); } catch {}
  }
  const verificationResults = verificationResultsFromEvents(eventLines, { harness, verificationCommands: input.verificationCommands || [] });
  const message = localWorkerTurnMessage({ summary, mode: input.mode, git: gitState, verificationResults });
  return {
    content: [{ type: "text", text: message }],
    structuredContent: {
      result: message,
      isError: false,
      localWorker: compactLocalWorkerSummary(summary, { plan, harness, gitEvidence: gitState }),
      verificationResults,
      durationMs: Date.now() - started,
      modelRouting,
    },
    isError: false,
  };
}

const server = new McpServer(
  { name: "local-worker-bridge", version: "0.1.0" },
  {
    instructions: "Use ask_local_worker for one bounded L1 turn of the llm-serving local worker (checklist edits, given test manifests, output collection, small GPU jobs through gpu-share) on a local llama-swap model. It never takes exclusive GPU work, benchmarks or deployment, never designs tests or draws conclusions, and has no sessions: every call is a fresh run.",
  },
);

server.registerTool(
  "get_local_worker_status",
  {
    title: "Check the local worker",
    description: "Read-only availability check: the worker entry point exists and gpu-lock shows no exclusive share (held or queued) and llama-swap is not paused.",
    inputSchema: { model: z.string().trim().min(1).optional() },
  },
  async () => {
    const status = localWorkerStatus();
    if (!status.available) {
      return {
        content: [{ type: "text", text: `Local worker is temporarily unavailable: ${status.reasons.join("; ")}. ${failureTag(status.failureClass || "transient_capacity")}` }],
        structuredContent: { ...status, isError: true },
        isError: true,
      };
    }
    return { content: [{ type: "text", text: "Local worker is available." }], structuredContent: status };
  },
);

server.registerTool(
  "ask_local_worker",
  {
    title: "Run the local worker",
    description: "Run one local-worker turn: the prompt becomes its task file; work mode writes in cwd, review mode is read-only (kernel sandbox).",
    inputSchema: {
      prompt: z.string().min(1).describe("The full turn prompt."),
      cwd: z.string().optional().describe("Workspace directory (the writer checkout in work mode)."),
      mode: z.enum(["review", "work"]).default("review"),
      model: z.string().trim().regex(/^[A-Za-z0-9_.:-]+$/).optional().describe(`llama-swap model id; default ${DEFAULT_LOCAL_WORKER_MODEL} (resident).`),
      harness: z.enum(LOCAL_WORKER_HARNESSES).optional(),
      timeoutSeconds: z.number().int().min(30).max(14400).default(600).describe("The collaboration's turnTimeoutSeconds."),
      verificationCommands: z.array(z.string()).max(20).optional(),
      label: z.string().max(60).optional(),
    },
  },
  async (input, extra) => runLocalWorker(input, extra),
);

if (process.env.LOCAL_WORKER_BRIDGE_NO_SERVE !== "1") {
  await server.connect(new StdioServerTransport());
  process.stdin.on("end", () => { shutdown("stdin closed"); });
  process.stdin.on("close", () => { shutdown("stdin closed"); });
}
