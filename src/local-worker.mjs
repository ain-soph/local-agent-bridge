// Local worker provider ("local"): one llm-collab turn = one run of the llm-serving local worker
// (platform/agent-bridge/local-worker/run), a headless Claude Code / Codex CLI driven by a model
// that llama-swap serves on this machine (default: the resident qwen4-35b-a3b), inside a macOS
// sandbox with no network, writes only in --cwd, and a gpu-lock share for the model it uses.
//
// The worker is an L1 executor: checklist-style mechanical edits, running a given test manifest,
// collecting raw output. It never designs experiments or draws conclusions. GPU policy (user,
// 2026-12-13): no-GPU tasks and SMALL GPU jobs that fit beside the resident model are fine; the
// worker runs them with `gpu-share MB -- CMD` (its run's broker takes a gpu-lock share with
// --fit-resident under a cap from the shared headroom). Anything needing an exclusive share
// (benchmarks, speed tests, lsw-apply, deployment, llama-swap model swaps), a share above the
// headroom, or GPU work longer than the worker's 60-minute limit goes to Claude Sonnet instead:
// when a gpu-share request does not fit, is refused, or finds the GPU busy, the adapter fails the
// turn definitely so the collaboration's standby writer (Claude with models.claude = Sonnet) takes
// over the same checkout.
//
// This module holds the pure parts of the adapter (turn plan, command line, exit-code mapping,
// evidence and message assembly, verification recording) so they can be tested without a worker.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { normalizeReportedCommand, verificationCommandIndex } from "./shell-command.mjs";

export const DEFAULT_LOCAL_WORKER_MODEL = "qwen4-35b-a3b";
export const LOCAL_WORKER_HARNESSES = Object.freeze(["claude", "codex"]);
// The worker's own hard-timeout range (run --timeout accepts 30 s to 60 min).
export const LOCAL_WORKER_MIN_TIMEOUT_SECONDS = 30;
export const LOCAL_WORKER_MAX_TIMEOUT_SECONDS = 3600;
// Kept free inside turnTimeoutSeconds for the worker's setup (gpu-lock, model check, proxies) and
// its shutdown (stop the harness process group: TERM, 10 s, KILL; release; summary).
export const LOCAL_WORKER_SHUTDOWN_MARGIN_SECONDS = 60;
// A GPU wait budget smaller than this is not worth waiting for: the turn fails fast as busy.
export const LOCAL_WORKER_MIN_WAIT_SECONDS = 60;

// Explicit failure classes travel in the error text (see provider-failover.mjs): the broker keeps
// only the reason string of an unavailable provider and classifies it again later.
export const failureTag = (failureClass) => `[failure-class: ${failureClass}]`;

export function localWorkerRunPath(environment = process.env) {
  return environment.LOCAL_WORKER_RUN
    || resolve(environment.HOME || homedir(), "llm-serving/platform/agent-bridge/local-worker/run");
}

export function localWorkerGpuLockPath(environment = process.env) {
  return environment.LOCAL_WORKER_GPU_LOCK
    || resolve(environment.HOME || homedir(), "llm-serving/bin/gpu-lock");
}

/**
 * Split one turn's wall-clock limit (turnTimeoutSeconds) between the worker's hard timeout, an
 * optional GPU wait, and the shutdown margin.
 * - harnessTimeoutSeconds = turnTimeoutSeconds - 60 s, clamped to the worker's 30 s..60 min.
 * - Waiting for the GPU happens only when the turn limit covers it: whatever remains above the
 *   60-minute worker cap plus the margin becomes run --wait-max (at least 60 s, else no wait and a
 *   busy GPU fails the turn at once as a retryable capacity failure).
 * - The adapter itself stops the run at turnTimeoutSeconds (a backstop; the worker's own timeout
 *   normally fires first).
 */
export function planLocalWorkerTurn({ turnTimeoutSeconds = 600 } = {}) {
  const limit = Math.max(1, Math.floor(Number(turnTimeoutSeconds) || 600));
  const harnessTimeoutSeconds = Math.min(
    LOCAL_WORKER_MAX_TIMEOUT_SECONDS,
    Math.max(LOCAL_WORKER_MIN_TIMEOUT_SECONDS, limit - LOCAL_WORKER_SHUTDOWN_MARGIN_SECONDS),
  );
  const spare = limit - LOCAL_WORKER_SHUTDOWN_MARGIN_SECONDS - harnessTimeoutSeconds;
  const waitSeconds = spare >= LOCAL_WORKER_MIN_WAIT_SECONDS ? spare : 0;
  return {
    turnTimeoutSeconds: limit,
    harnessTimeoutSeconds,
    waitSeconds,
    clamped: limit - LOCAL_WORKER_SHUTDOWN_MARGIN_SECONDS > LOCAL_WORKER_MAX_TIMEOUT_SECONDS,
  };
}

export function localWorkerArgs({
  cwd,
  model = DEFAULT_LOCAL_WORKER_MODEL,
  harness = "claude",
  plan,
  taskFile,
  label = null,
  readOnly = false,
}) {
  if (!cwd) throw new Error("The local worker needs a working directory.");
  if (!taskFile) throw new Error("The local worker needs a task file.");
  if (!LOCAL_WORKER_HARNESSES.includes(harness)) throw new Error(`Local worker harness must be one of ${LOCAL_WORKER_HARNESSES.join(", ")}.`);
  if (!/^[A-Za-z0-9_.:-]+$/.test(model)) throw new Error(`Invalid local worker model id: ${model}`);
  const args = [
    "--cwd", cwd,
    "--model", model,
    "--harness", harness,
    "--timeout", `${plan.harnessTimeoutSeconds}s`,
  ];
  if (plan.waitSeconds > 0) args.push("--wait-max", String(plan.waitSeconds));
  if (readOnly) args.push("--read-only");
  // Bridge turns: only the resident model (a non-resident one would take its whole llama-swap reservation, beyond the
  // shared headroom; llm-collab refuses it up front too), and the run stops by itself if this adapter dies.
  args.push("--resident-only", "--exit-with-parent");
  if (label) args.push("--label", String(label).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40));
  args.push("--task-file", taskFile);
  return args;
}

// The worker's stdout is one JSON summary (pretty-printed), or one busy line for exit 75.
export function parseLocalWorkerStdout(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const start = text.lastIndexOf("\n{");
  for (const candidate of [start >= 0 ? text.slice(start + 1) : null, ...text.split("\n").reverse()]) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch {}
  }
  return null;
}

function oneLine(text, maximum = 300) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, maximum);
}

/**
 * Map the worker's exit to a bridge outcome.
 * 0 -> the turn is done (whether the task is done is for the orchestrator to verify);
 * 75 -> busy / yielded GPU share: a definite, retryable capacity failure;
 * 124 (or the adapter's own turn deadline) -> a definite timeout failure;
 * 2 -> invalid request; 3 -> model or environment failure; anything else -> provider failure.
 */
export function classifyLocalWorkerExit({ code, signal = null, summary = null, stderrTail = "", plan, timedOut = false, cancelled = false }) {
  if (cancelled) return { ok: false, cancelled: true, failureClass: "cancelled", message: "Local worker turn was cancelled; the worker stopped its harness and released its GPU share." };
  if (timedOut) {
    return {
      ok: false,
      failureClass: "transport",
      message: `Local worker delegation timed out after the ${plan.turnTimeoutSeconds} s turn limit; the bridge stopped the worker. ${failureTag("transport")}`,
    };
  }
  if (code === 0) return { ok: true };
  const reason = oneLine(summary?.reason || summary?.status || "") || oneLine(stderrTail);
  if (code === 75) {
    const yielded = summary?.status === "yielded" || /yield/i.test(stderrTail);
    const what = yielded ? "its GPU share yielded to a returning user" : "the GPU is busy (gpu-lock)";
    return {
      ok: false,
      failureClass: "transient_capacity",
      retryable: true,
      message: `Local worker is temporarily unavailable: ${what}${plan?.waitSeconds ? ` after waiting up to ${plan.waitSeconds} s` : ""}. Retry later. ${failureTag("transient_capacity")}${reason ? ` Detail: ${reason}` : ""}`,
    };
  }
  if (code === 124) {
    return {
      ok: false,
      failureClass: "transport",
      message: `Local worker delegation timed out after the ${plan.harnessTimeoutSeconds} s turn limit (the worker's hard timeout inside turnTimeoutSeconds ${plan.turnTimeoutSeconds} s). ${failureTag("transport")}`,
    };
  }
  if (code === 2) {
    return { ok: false, failureClass: "invalid_request", message: `Local worker rejected the request (invalid argument). ${failureTag("invalid_request")}${reason ? ` Detail: ${reason}` : ""}` };
  }
  if (code === 3) {
    return { ok: false, failureClass: "configuration", message: `Local worker model or environment setup failed. ${failureTag("configuration")}${reason ? ` Detail: ${reason}` : ""}` };
  }
  const how = code === null || code === undefined ? `was stopped by ${signal || "a signal"}` : `exited with code ${code}`;
  return { ok: false, failureClass: "provider_failure", message: `Local worker harness ${how}. ${failureTag("provider_failure")}${reason ? ` Detail: ${reason}` : ""}` };
}

const STATUS_LINE = /^STATUS:\s*(CONTINUE|AGREED|NEEDS_USER)\b.*$/i;
const AUTHORITY_LINE = /^(HANDOFF|DECISION|VOTE):/i;

// The worker's report without protocol lines it has no authority to write: HANDOFF (the bridge
// writes it from observed evidence), DECISION and VOTE (the local worker never decides or votes),
// and STATUS (re-added once, at the end). Returns the text and the worker's last STATUS, if any.
export function sanitizeWorkerReport(text) {
  let status = null;
  const kept = [];
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    const match = trimmed.match(STATUS_LINE);
    if (match) { status = match[1].toUpperCase(); continue; }
    if (AUTHORITY_LINE.test(trimmed)) continue;
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), status };
}

export function verificationResultsFromEvents(eventLines, { harness, verificationCommands = [] } = {}) {
  const index = verificationCommandIndex(verificationCommands);
  if (!index.size) return [];
  const results = [];
  const pending = new Map();
  const record = (reported, exitCode, output, startedAt, completedAt) => {
    const configured = index.get(normalizeReportedCommand(reported));
    if (configured === undefined || !Number.isInteger(exitCode)) return;
    const serialized = String(output ?? "");
    results.push({
      command: configured,
      reportedCommand: reported,
      exitCode,
      startedAt: startedAt || null,
      completedAt: completedAt || null,
      outputDigest: createHash("sha256").update(serialized).digest("hex"),
      outputSummary: serialized.length > 1000 ? `${serialized.slice(0, 1000)}…` : serialized,
    });
  };
  for (const raw of eventLines) {
    let event;
    try { event = JSON.parse(raw); } catch { continue; }
    if (harness === "codex") {
      const item = event?.item;
      if (event?.type === "item.completed" && item?.type === "command_execution" && typeof item.command === "string") {
        record(item.command.trim(), item.exit_code, item.aggregated_output, null, null);
      }
      continue;
    }
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (event.type === "assistant" && part?.type === "tool_use" && part.name === "Bash" && typeof part.input?.command === "string") {
        pending.set(part.id, { command: part.input.command.trim(), at: event.timestamp || null });
      } else if (event.type === "user" && part?.type === "tool_result" && pending.has(part.tool_use_id)) {
        const started = pending.get(part.tool_use_id);
        pending.delete(part.tool_use_id);
        const output = Array.isArray(part.content)
          ? part.content.map((piece) => (typeof piece === "string" ? piece : piece?.text || "")).join("")
          : String(part.content ?? "");
        // Claude Code reports a failing command as an error result that starts with "Exit code N".
        const exitCode = part.is_error ? Number(output.match(/^Exit code (\d+)/)?.[1] ?? 1) : 0;
        record(started.command, exitCode, output, started.at, event.timestamp || null);
      }
    }
  }
  return results;
}

// A compact copy of the worker's JSON summary for turn metadata (no final_message: that is the
// turn message itself).
export function compactLocalWorkerSummary(summary, extra = {}) {
  if (!summary || typeof summary !== "object") return { ...extra };
  const keep = [
    "status", "exit_code", "harness", "model", "backend", "sampling", "gpu_share", "run_dir", "seconds",
    "model_responses", "num_turns", "tool_calls", "tool_calls_by_name", "tool_errors", "tool_format_errors",
    "permission_denials", "external_network_attempts", "usage", "engine", "git", "gpu_sub_shares",
  ];
  const compact = Object.fromEntries(keep.filter((key) => summary[key] !== undefined).map((key) => [key, summary[key]]));
  if (summary.api) compact.api = { model_calls: summary.api.model_calls, errors: summary.api.errors, denied_count: summary.api.denied_count };
  return { ...compact, ...extra };
}

/**
 * The turn message: the worker's sanitized report, then evidence the bridge observed itself
 * (exit, model, GPU share, timings, tools, git, verification runs), then in work mode a HANDOFF
 * built from that evidence (never "completed": the orchestrator verifies), then one STATUS line.
 */
export function localWorkerTurnMessage({ summary, mode, git = {}, verificationResults = [] }) {
  const report = sanitizeWorkerReport(summary?.final_message || "");
  const seconds = summary?.seconds || {};
  const byName = Object.entries(summary?.tool_calls_by_name || {}).map(([name, count]) => `${name} ${count}`).join(", ");
  const share = summary?.gpu_share ? `${summary.gpu_share.kind || "?"} (${summary.gpu_share.mb ?? "?"} MB)` : "none";
  const changed = git.changedFiles || [];
  const lines = [
    report.text || "(The local worker wrote no final report.)",
    "",
    "Local worker evidence (observed by the bridge, not the worker's own claims):",
    `- run: status ${summary?.status ?? "?"}, exit ${summary?.exit_code ?? "?"}, model ${summary?.model ?? "?"} (${summary?.backend ?? "?"}), harness ${summary?.harness ?? "?"}, GPU share ${share}`,
    `- time: GPU wait ${seconds.wait_for_gpu ?? "?"} s, model ready ${seconds.model_ready ?? "?"} s, harness ${seconds.harness ?? "?"} s, total ${seconds.total ?? "?"} s; model calls ${summary?.api?.model_calls ?? summary?.model_responses ?? "?"}`,
    `- tools: ${summary?.tool_calls ?? "?"} calls${byName ? ` (${byName})` : ""}, ${summary?.tool_errors ?? "?"} errors, ${summary?.tool_format_errors ?? "?"} format errors; external network attempts ${summary?.external_network_attempts ?? "?"}`,
    `- git: HEAD ${git.headBefore ? git.headBefore.slice(0, 12) : "?"} -> ${git.headAfter ? git.headAfter.slice(0, 12) : "?"}${git.commits ? ` (${git.commits} new commit${git.commits === 1 ? "" : "s"})` : " (no new commit)"}; changed files: ${changed.length ? changed.slice(0, 20).join(", ") + (changed.length > 20 ? `, … (${changed.length})` : "") : "none"}; uncommitted: ${(summary?.git?.status || []).length}`,
  ];
  for (const record of (Array.isArray(summary?.gpu_sub_shares) ? summary.gpu_sub_shares : []).slice(0, 10)) {
    lines.push(`- gpu-share: ${record.mb ?? "?"} MB \`${(record.argv || []).join(" ").slice(0, 120)}\` -> ${record.outcome ?? "?"} (exit ${record.exit ?? "?"})`);
  }
  for (const result of verificationResults) lines.push(`- verification: \`${result.command}\` exit ${result.exitCode}`);
  if (summary?.run_dir) lines.push(`- logs: ${summary.run_dir}`);
  let status = report.status;
  if (!status) {
    status = "AGREED";
    lines.push("- status: the worker wrote no STATUS line; the bridge reports AGREED only because the run finished (exit 0). The orchestrator must verify the result.");
  }
  if (mode === "work") {
    const blocked = status === "NEEDS_USER";
    const handoff = {
      outcome: blocked ? "blocked" : "needs_review",
      summary: blocked
        ? "The local worker reported that it is blocked; see its report above."
        : "The local worker run finished; the orchestrator must verify the diff and rerun the tests before accepting it.",
      artifacts: changed.slice(0, 50),
      verification: verificationResults.slice(0, 50).map((result) => `${result.command} -> exit ${result.exitCode}`),
      commit: git.commits ? git.headAfter : null,
      pullRequest: null,
      remaining: [],
      nextAction: blocked ? "needs_user" : "chair_verify",
    };
    lines.push(`HANDOFF: ${JSON.stringify(handoff)}`);
  }
  lines.push(`STATUS: ${status}`);
  return lines.join("\n");
}

// The contract the adapter adds to every task it gives the worker.
export function localWorkerContract({ mode }) {
  const access = mode === "work"
    ? "You are the designated writer for this bounded task. Edit files only in this checkout, run the commands the task lists, and when the checklist is done commit your changes with git (git add, git commit) unless the task says not to commit. Never push."
    : "This is a read-only turn: do not edit, create or delete files (writes to this directory are blocked), and run no GPU jobs (gpu-share is refused). Report findings only.";
  return [
    "",
    "Local worker contract (llm-collab provider \"local\", L1 executor):",
    `- ${access}`,
    "- This contract and your sandbox take precedence over the shared policy lines in the task above: its Permissions line (full control, no sandbox, benchmarks), GPU line (gpu-lock) and Waiting line (gpu-lock queues, background jobs) are for the other providers, not for you.",
    "- Follow the checklist and the test manifest exactly as given: do not design experiments, choose, add or skip tests, change thresholds, or draw conclusions; report raw results (commands, exit codes, test summaries).",
    "- GPU: never call gpu-lock or llama-swap, never load models yourself, never time or benchmark anything. A small GPU job the task lists runs as `gpu-share MB -- COMMAND` (MB = the job's peak GPU memory as the task declares it). If gpu-share exits 4 (does not fit beside the resident model), 2 (not allowed here: exclusive, benchmarks, deployment, llama-swap) or 75 (GPU busy or yielded), stop at once and end with STATUS: NEEDS_USER: the task then goes to Claude Sonnet.",
    "- Do not write HANDOFF, DECISION or VOTE lines; the bridge writes the handoff from observed evidence.",
    "- End your report with exactly one line: STATUS: AGREED when every step is done, or STATUS: NEEDS_USER if you are blocked.",
  ].join("\n");
}

/**
 * Availability from `gpu-lock status` (read-only for the lock state): the local worker cannot run
 * while an exclusive share is held or queued (benchmarks, lsw-apply: they pause llama-swap and need
 * the whole pool) or while llama-swap is paused or unreachable. Shared shares do not block it: the
 * default resident model needs only a 1 MB --uses-resident share.
 */
export function localWorkerAvailabilityFromStatus(text) {
  const lines = String(text || "").split("\n").map((line) => line.replace(/\s+$/, ""));
  const pool = Number(lines.map((line) => line.match(/^(?:free \(\d+|reserved \d+) of (\d+) MB/)?.[1]).find(Boolean));
  const reasons = [];
  const holders = [];
  for (const line of lines) {
    const holder = line.match(/^ {2}([A-Za-z0-9_.]+): (\d+) MB/);
    if (holder) {
      holders.push(holder[1]);
      if (Number.isFinite(pool) && pool > 0 && Number(holder[2]) >= pool) reasons.push(`exclusive gpu-lock share held by ${holder[1]}`);
    }
    const queue = line.match(/^queue:(.*)$/);
    if (queue && Number.isFinite(pool) && pool > 0) {
      for (const entry of queue[1].trim().split(/\s+/).filter(Boolean)) {
        const ticket = entry.match(/^([^=]+)=(\d+)MB/);
        if (ticket && Number(ticket[2]) >= pool) reasons.push(`exclusive gpu-lock request queued by ${ticket[1]}`);
      }
    }
    if (/^llama-swap: paused for the holders/.test(line) || /^llama-swap: PAUSED/.test(line)) reasons.push("llama-swap is paused");
    if (/^llama-swap: state unknown/.test(line)) reasons.push(`llama-swap is unreachable (${line.replace(/^llama-swap: /, "")})`);
  }
  if (!lines.some((line) => /^(free|reserved) /.test(line))) reasons.push("gpu-lock status was not readable");
  return { available: reasons.length === 0, reasons, holders, poolMb: Number.isFinite(pool) ? pool : null };
}


// gpu-share outcomes (summary.gpu_sub_shares, one record per request) that mean the task is not for
// the local worker right now. Unless the worker still finished every step (STATUS: AGREED), the turn
// becomes a definite failure, so the standby writer (Claude Sonnet) takes over the same checkout.
const SUB_SHARE_BLOCKS = Object.freeze({
  "does-not-fit": { failureClass: "policy", what: "a GPU job does not fit beside the resident model" },
  refused: { failureClass: "policy", what: "a GPU request is not allowed inside the local worker (exclusive share, benchmark, llama-swap or deployment)" },
  busy: { failureClass: "transient_capacity", what: "the GPU was busy for a gpu-share job" },
  yielded: { failureClass: "transient_capacity", what: "a gpu-share job yielded to a returning user" },
});

export function gpuSubShareBlock(summary, reportStatus) {
  if (reportStatus === "AGREED") return null;
  const records = Array.isArray(summary?.gpu_sub_shares) ? summary.gpu_sub_shares : [];
  const blocking = records.filter((record) => SUB_SHARE_BLOCKS[record?.outcome]);
  if (!blocking.length) return null;
  const last = blocking[blocking.length - 1];
  const rule = SUB_SHARE_BLOCKS[last.outcome];
  const detail = oneLine(last.message || "", 400);
  return {
    ok: false,
    failureClass: rule.failureClass,
    message: `Local worker cannot finish this task: ${rule.what} (gpu-share ${last.mb ?? "?"} MB, exit ${last.exit ?? "?"}). Use Claude Sonnet for it (the L1 fallback). ${failureTag(rule.failureClass)}${detail ? ` Detail: ${detail}` : ""}`,
  };
}
