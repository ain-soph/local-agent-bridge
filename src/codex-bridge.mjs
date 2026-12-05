#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServer } from "./codex-app-server.mjs";
import { normalizeReportedCommand, verificationCommandIndex } from "./shell-command.mjs";
import { loadConfiguredFallbackModels, normalizeFallbackModels } from "./model-fallbacks.mjs";
import { resolveModelRoute } from "./model-policy.mjs";
import { loadConfiguredCodexModel } from "./provider-model-settings.mjs";
import { negotiateProviderCapabilities } from "./provider-cli-capabilities.mjs";

const WORKSPACE_ROOT = realpathSync(process.env.BRIDGE_WORKSPACE_ROOT || process.env.BRIDGE_ROOT || process.cwd());
const MAX_OUTPUT_CHARS = 200_000;
// How long each stop step waits: for the interrupted turn to end, then for the app-server to
// exit after stdin EOF, then after SIGTERM before SIGKILL.
const TERMINATE_GRACE_MS = positiveInteger(process.env.CODEX_BRIDGE_TERMINATE_GRACE_MS, 10_000);
// Idle limit: a turn that produces no app-server event for this long while no tool is running
// is interrupted. Any thread event (message or reasoning deltas, command output, item and
// turn lifecycle, token usage) renews it, and a running tool (command, MCP call, web search,
// file change) suspends it: a silent command such as a GPU queue wait is bounded only by the
// wall-clock turn limit. MCP callers may pass idleTimeoutSeconds per call.
const IDLE_TIMEOUT_SECONDS = positiveInteger(process.env.CODEX_BRIDGE_IDLE_TIMEOUT_SECONDS, 900);
// Liveness only: Codex can stay silent while one long command runs (for example a
// GPU queue wait). Callers must not rely on these to keep a call alive.
const HEARTBEAT_MS = 60_000;
// Codex app-server sessions owned by in-flight calls, so a cancelled call or a closed
// client interrupts their turn and ends the app-server instead of leaving it running.
const activeCodexRuns = new Set();
// Item types that run a tool. While one is in progress the idle limit is suspended.
const TOOL_ITEM_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch",
  "collabAgentToolCall", "imageGeneration", "sleep",
]);
// Item types whose duration counts as tool time in the timing evidence.
const TIMED_TOOL_TYPES = new Set(["commandExecution", "mcpToolCall", "webSearch"]);

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function logLine(message) {
  try {
    process.stderr.write(`[codex-bridge ${new Date().toISOString()}] ${message}\n`);
  } catch {}
}
function overloadRetryPrompt(originalPrompt) {
  return `A previous model attempt failed because that model was overloaded. Inspect the workspace before acting so you preserve any completed work, then complete this original request:\n\n${originalPrompt}`;
}

function findCodex() {
  const candidates = [
    process.env.CODEX_BRIDGE_CODEX_BIN,
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    join(homedir(), ".codex/plugins/.plugin-appserver/codex"),
  ];
  for (const directory of (process.env.PATH || "").split(delimiter)) {
    if (directory) candidates.push(join(directory, "codex"));
  }
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error("A working Codex binary was not found. Set CODEX_BRIDGE_CODEX_BIN.");
  return found;
}

const CODEX_BIN = findCodex();
const CODEX_CAPABILITIES = negotiateProviderCapabilities({ provider: "codex", binary: CODEX_BIN });

function projectDirectory(requested) {
  const candidate = resolve(WORKSPACE_ROOT, requested || ".");
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    throw new Error(`Working directory does not exist: ${candidate}`);
  }
  const actual = realpathSync(candidate);
  const fromRoot = relative(WORKSPACE_ROOT, actual);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Working directory must stay within ${WORKSPACE_ROOT}`);
  }
  return actual;
}

function clipped(value, maximum = MAX_OUTPUT_CHARS) {
  if (value.length <= maximum) return value;
  return `${value.slice(0, maximum)}\n\n[bridge output truncated]`;
}

function isModelOverload(message) {
  return /\bno requested model is currently available\b|(?:^|[^a-z0-9])overloaded(?:[^a-z0-9]|$)|\bmodel[_ -]?overload(?:ed)?\b|\bover[_ -]?capacity\b|\bmodel\b[^\n]{0,80}\bat capacity\b|\bno capacity\b[^\n]{0,80}\bmodel\b|\bmodel\b[^\n]{0,80}\bhigh demand\b|\bhigh demand\b[^\n]{0,80}\bmodel\b|\bexperiencing high demand\b/i.test(message);
}

function turnErrorText(error) {
  if (!error) return null;
  if (typeof error === "string") return error.trim() || null;
  const info = typeof error.codexErrorInfo === "string" ? error.codexErrorInfo : null;
  return [error.message, error.additionalDetails, info]
    .filter((value) => typeof value === "string" && value.trim())
    .join(" — ") || null;
}

function itemSummary(method, item) {
  if (item.type === "agentMessage") {
    return method === "item/completed" && typeof item.text === "string" && item.text.trim()
      ? clipped(item.text.trim(), 500)
      : null;
  }
  if (item.type === "commandExecution") {
    return method === "item/started"
      ? `Codex is running workspace command: ${clipped(String(item.command || "unknown"), 300)}`
      : `Codex finished workspace command: ${clipped(String(item.command || "unknown"), 300)}${item.exitCode === null || item.exitCode === undefined ? "." : ` (exit ${item.exitCode}).`}`;
  }
  if (item.type === "fileChange") return "Codex is applying workspace changes.";
  if (item.type === "mcpToolCall") return "Codex is using an MCP tool.";
  if (item.type === "webSearch") return "Codex is searching the web.";
  return null;
}

function turnLimitError(turnLimit, exit) {
  const stopped = exit
    ? ` The bridge stopped Codex: ${exit}.`
    : " The limit was reached before the next Codex attempt could start.";
  const error = new Error(`Codex delegation timed out after the ${turnLimit.budgetSeconds} s turn limit (turnTimeoutSeconds ${turnLimit.timeoutSeconds} s x ${turnLimit.attempts} model attempt${turnLimit.attempts === 1 ? "" : "s"}).${stopped} Commands Codex started end with it unless they were detached; partial work stays in the workspace. Use a larger turnTimeoutSeconds (up to 14400) for a longer turn.`);
  error.turnTimeout = true;
  return error;
}

function idleLimitError(idleSeconds, exit) {
  const error = new Error(`Codex delegation made no progress for ${idleSeconds} s: no app-server event arrived while no tool was running (idle limit ${idleSeconds} s). The bridge stopped Codex: ${exit}. Partial work stays in the workspace; continue the same thread to resume it.`);
  error.idleTimeout = true;
  return error;
}

function delay(ms) {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  });
}

async function runCodexAttempt({
  prompt,
  cwd,
  sandbox,
  approvalPolicy,
  config = {},
  model,
  threadId,
  verificationCommands = [],
  onProgress,
  turnLimit = null,
  idleTimeoutSeconds = IDLE_TIMEOUT_SECONDS,
  signal = null,
}) {
  if (process.env.CODEX_BRIDGE_ACTIVE === "1") {
    throw new Error("Nested Codex bridge invocation blocked to prevent an agent loop.");
  }
  const actualCwd = projectDirectory(cwd);
  if (!CODEX_CAPABILITIES.appServer?.stdio) {
    throw new Error(`Installed Codex ${CODEX_CAPABILITIES.version} does not support the app-server stdio transport (codex app-server --stdio).`);
  }
  if (turnLimit && Date.now() >= turnLimit.deadlineAt) throw turnLimitError(turnLimit, null);
  if (signal?.aborted) throw new Error("Codex call was cancelled by the MCP client before Codex started.");

  const wallStartedAt = Date.now();
  let sessionId = threadId || null;
  let sessionModel = null;
  let sessionReasoningEffort = null;
  let turnId = null;
  let turnStart = null;
  let finalMessage = "";
  let eventError = null;
  let firstEventMs = null;
  let toolMs = 0;
  let toolCalls = 0;
  let lastActivityAt = wallStartedAt;
  let finished = false;
  const activeTools = new Map();
  const runningTools = new Set();
  // Codex reports commands wrapped in a login shell (/bin/zsh -lc '...'); match the unwrapped
  // script exactly against the configured commands and record the configured spelling.
  const verificationIndex = verificationCommandIndex(verificationCommands);
  const verificationResults = [];
  let reviewPublished = false;
  // Token usage of this turn from thread/tokenUsage/updated. Its `total` is cumulative for the
  // thread (a resumed thread first replays the previous turn's total), so this turn's usage is
  // the growth of `total` across this turn's updates; with no earlier total, the first update's
  // `last` (one model call) is its growth. totalTokens = inputTokens (including cached input)
  // + outputTokens (including reasoning), the same basis as the Claude adapter's
  // input + cache creation + cache read + output.
  const USAGE_FIELDS = ["totalTokens", "inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens"];
  const turnUsage = Object.fromEntries(USAGE_FIELDS.map((field) => [field, 0]));
  let threadTotalSeen = null;
  let tokenUsageUpdates = 0;
  let startedTurnId = null;
  // Turn ids of this attempt (turn/start, turn/started, and any id a steer answers with).
  const ownTurnIds = new Set();
  const steers = [];

  let settleTurn;
  let failTurn;
  let turnSettled = false;
  const turnDone = new Promise((resolveTurn, rejectTurn) => { settleTurn = resolveTurn; failTurn = rejectTurn; });
  turnDone.catch(() => {});

  const onItem = (method, item, observedAt) => {
    const key = item.id || `${item.type}:${toolCalls}`;
    if (TOOL_ITEM_TYPES.has(item.type)) {
      if (method === "item/started") runningTools.add(key);
      else runningTools.delete(key);
    }
    if (TIMED_TOOL_TYPES.has(item.type) && method === "item/started") {
      activeTools.set(key, {
        observedAt,
        startedAt: new Date(observedAt).toISOString(),
        command: item.type === "commandExecution" ? String(item.command || "").trim() : null,
      });
      toolCalls += 1;
    } else if (TIMED_TOOL_TYPES.has(item.type) && method === "item/completed") {
      const started = activeTools.get(key);
      if (started !== undefined) {
        toolMs += Math.max(0, observedAt - started.observedAt);
        const configuredCommand = started.command === null ? undefined : verificationIndex.get(normalizeReportedCommand(started.command));
        if (configuredCommand !== undefined && Number.isInteger(item.exitCode)) {
          const serializedOutput = String(item.aggregatedOutput ?? "");
          verificationResults.push({
            command: configuredCommand,
            reportedCommand: started.command,
            exitCode: item.exitCode,
            startedAt: started.startedAt,
            completedAt: new Date(observedAt).toISOString(),
            outputDigest: createHash("sha256").update(serializedOutput).digest("hex"),
            outputSummary: clipped(serializedOutput, 1_000),
          });
        }
        activeTools.delete(key);
      }
      const server = String(item.server || "").replace(/^mcp__/, "");
      const tool = String(item.tool || "").replace(/^mcp__github_review__/, "");
      if (item.type === "mcpToolCall"
        && server === "github_review"
        && tool === "submit_pr_review"
        && !item.error
        && String(item.status || "").toLowerCase() === "completed") {
        reviewPublished = true;
      }
    }
    if (method === "item/completed" && item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
      finalMessage = item.text.trim();
    }
    const summary = itemSummary(method, item);
    if (summary) onProgress(summary);
  };

  const onNotification = (method, params) => {
    const eventThread = params.threadId ?? params.thread?.id ?? null;
    if (!eventThread || (sessionId && eventThread !== sessionId)) return;
    const observedAt = Date.now();
    lastActivityAt = observedAt;
    if (firstEventMs === null) firstEventMs = observedAt - wallStartedAt;
    if (method === "thread/tokenUsage/updated") {
      const total = params.tokenUsage?.total;
      const last = params.tokenUsage?.last;
      const ours = Boolean(params.turnId) && ownTurnIds.has(params.turnId);
      if (ours && total) {
        tokenUsageUpdates += 1;
        for (const field of USAGE_FIELDS) {
          const growth = threadTotalSeen
            ? Number(total[field] || 0) - Number(threadTotalSeen[field] || 0)
            : Number(last?.[field] || 0);
          if (Number.isFinite(growth) && growth > 0) turnUsage[field] += growth;
        }
      }
      if (total) threadTotalSeen = total;
    } else if (method === "turn/started") {
      if (!startedTurnId && params.turn?.id) {
        startedTurnId = params.turn.id;
        ownTurnIds.add(startedTurnId);
      }
      onProgress("Codex is analyzing the task.");
    } else if (method === "item/started" || method === "item/completed") {
      onItem(method, params.item || {}, observedAt);
    } else if (method === "error") {
      const text = turnErrorText(params.error) || "Codex reported an error.";
      if (params.willRetry) {
        onProgress(`Codex hit an error and is retrying: ${clipped(text, 300)}`);
      } else {
        eventError = text;
        onProgress("Codex reported an error.");
      }
    } else if (method === "turn/completed") {
      const turn = params.turn || {};
      if (turn.id && ownTurnIds.size && !ownTurnIds.has(turn.id)) return;
      onProgress(turn.status === "completed" ? "Codex finished the turn." : `Codex turn ended: ${turn.status || "unknown"}.`);
      turnSettled = true;
      settleTurn(turn);
    }
  };

  const server = new CodexAppServer({
    binary: CODEX_BIN,
    cwd: actualCwd,
    env: { ...process.env, CODEX_BRIDGE_ACTIVE: "1" },
    onNotification,
  });
  server.exited.then((info) => {
    if (turnSettled) return;
    const detail = server.stderrTail();
    const error = new Error(clipped(`Codex app-server exited with ${info.error?.message || info.code || info.signal} before the turn finished.${detail ? ` ${detail}` : ""}`));
    error.modelOverloaded = isModelOverload(error.message);
    failTurn(error);
  });

  // Set when the bridge itself stops Codex: at the turn limit, at the idle limit, on
  // cancellation, or when the MCP client disconnects. The bridge first interrupts the
  // running turn (turn/interrupt), so Codex ends it and its commands and records the turn as
  // interrupted, then ends the app-server: stdin EOF, SIGTERM, SIGKILL, one grace each.
  let stopping = null;
  const stop = (reason) => {
    if (stopping || finished || !server.running) return stopping?.done;
    stopping = { reason, steps: [] };
    const what = {
      turn_limit: `Codex reached the ${turnLimit?.budgetSeconds} s turn limit`,
      idle: `Codex produced no app-server event for ${idleTimeoutSeconds} s while no tool was running`,
      cancelled: "The MCP client cancelled the Codex call",
      disconnected: "The MCP client disconnected",
    }[reason];
    const message = `${what}; the bridge is interrupting the Codex turn (turn/interrupt), then ends the app-server (pid ${server.pid}): stdin EOF, SIGTERM and SIGKILL, ${TERMINATE_GRACE_MS} ms apart.`;
    logLine(message);
    onProgress(message);
    stopping.done = (async () => {
      if (!turnId && turnStart) {
        await Promise.race([turnStart.then(() => {}, () => {}), delay(TERMINATE_GRACE_MS)]);
      }
      if (turnId && !turnSettled && server.running) {
        try {
          await server.request("turn/interrupt", { threadId: sessionId, turnId }, { timeoutMs: TERMINATE_GRACE_MS });
          stopping.steps.push(`sent turn/interrupt for turn ${turnId}`);
        } catch (error) {
          stopping.steps.push(`turn/interrupt failed (${error.message})`);
        }
        const ended = await Promise.race([turnDone.then((turn) => turn.status || "ended", () => null), delay(TERMINATE_GRACE_MS).then(() => undefined)]);
        stopping.steps.push(ended === undefined
          ? `the turn had not ended ${TERMINATE_GRACE_MS} ms later`
          : ended ? `the turn ended ${ended}` : "the app-server exited first");
      }
      const closed = await server.close({ graceMs: TERMINATE_GRACE_MS });
      stopping.steps.push(`ended the app-server (${closed.steps.length ? closed.steps.join(", then ") : "already exited"}; exit ${closed.code ?? closed.signal ?? "unknown"})`);
      logLine(`Codex stop (${reason}): ${stopping.steps.join("; ")}.`);
    })();
    return stopping.done;
  };
  // Mid-turn correction (turn/steer): adds user input to the running turn without restarting it.
  const steer = async (text) => {
    if (finished || stopping || !server.running || turnSettled) {
      throw new Error("The Codex turn has already ended; there is nothing to steer. Continue the collaboration instead.");
    }
    if (!turnId && turnStart) await Promise.race([turnStart.then(() => {}, () => {}), delay(TERMINATE_GRACE_MS)]);
    const activeTurn = turnId || startedTurnId;
    if (!activeTurn || turnSettled) throw new Error("The Codex turn has not started yet or has already ended; nothing to steer.");
    const answer = await server.request("turn/steer", {
      threadId: sessionId,
      expectedTurnId: activeTurn,
      input: [{ type: "text", text, text_elements: [] }],
    }, { timeoutMs: TERMINATE_GRACE_MS * 3 });
    lastActivityAt = Date.now();
    const record = { at: new Date().toISOString(), turnId: answer.turnId || activeTurn, characters: text.length };
    ownTurnIds.add(record.turnId);
    steers.push(record);
    logLine(`Steered Codex turn ${record.turnId} on thread ${sessionId} (${text.length} characters).`);
    onProgress(`Codex received a steering message for the running turn (${text.length} characters).`);
    return { threadId: sessionId, turnId: record.turnId };
  };
  const run = {
    stop,
    steer,
    get threadId() { return sessionId; },
    get turnId() { return turnId || startedTurnId; },
  };
  activeCodexRuns.add(run);
  const deadlineTimer = turnLimit
    ? setTimeout(() => stop("turn_limit"), Math.max(0, turnLimit.deadlineAt - Date.now()))
    : null;
  deadlineTimer?.unref?.();
  const idleMs = idleTimeoutSeconds * 1000;
  const idleTimer = setInterval(() => {
    if (stopping || finished) return;
    const now = Date.now();
    if (runningTools.size) {
      lastActivityAt = now;
      return;
    }
    if (now - lastActivityAt >= idleMs) stop("idle");
  }, Math.max(50, Math.min(Math.floor(idleMs / 4), 15_000)));
  idleTimer.unref?.();
  const onAbort = () => stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });

  const stoppedError = () => {
    const exit = stopping.steps.join(", then ");
    if (stopping.reason === "turn_limit") return turnLimitError(turnLimit, exit);
    if (stopping.reason === "idle") return idleLimitError(idleTimeoutSeconds, exit);
    return new Error(`Codex call was stopped because ${stopping.reason === "cancelled" ? "the MCP client cancelled it" : "the MCP client disconnected"}; the bridge ${exit}.`);
  };

  try {
    await server.initialize();
    lastActivityAt = Date.now();
    const threadParams = { cwd: actualCwd, sandbox, approvalPolicy };
    if (config && Object.keys(config).length) threadParams.config = config;
    if (model) threadParams.model = model;
    const opened = threadId
      ? await server.request("thread/resume", { threadId, ...threadParams })
      : await server.request("thread/start", threadParams);
    sessionId = opened.thread?.id || threadId;
    if (!sessionId) throw new Error("Codex app-server returned no thread id.");
    // The model and reasoning effort Codex resolved for this session (config.toml plus overrides).
    sessionModel = opened.model || null;
    sessionReasoningEffort = opened.reasoningEffort || null;
    logLine(`Codex thread ${sessionId} ${threadId ? "resumed" : "started"}: model ${sessionModel || "unknown"}, reasoning effort ${sessionReasoningEffort || "unknown"}${config?.model_reasoning_effort ? ` (requested ${config.model_reasoning_effort})` : ""}.`);
    lastActivityAt = Date.now();
    if (firstEventMs === null) firstEventMs = lastActivityAt - wallStartedAt;
    onProgress(`Codex session started (model ${sessionModel || "unknown"}, reasoning effort ${sessionReasoningEffort || "unknown"}).`);
    if (stopping) throw new Error("stopped");
    turnStart = server.request("turn/start", {
      threadId: sessionId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
    });
    const started = await turnStart;
    turnId = started.turn?.id || null;
    if (turnId) ownTurnIds.add(turnId);
    const turn = await turnDone;
    if (stopping) throw new Error("stopped");
    finished = true;
    if (turn.status !== "completed") {
      const reason = turnErrorText(turn.error) || eventError
        || (turn.status === "interrupted" ? "The Codex turn was interrupted outside the bridge." : `The Codex turn ended with status ${turn.status || "unknown"}.`);
      const error = new Error(clipped(reason));
      error.modelOverloaded = turn.error?.codexErrorInfo === "serverOverloaded" || isModelOverload(error.message);
      throw error;
    }
    const totalMs = Date.now() - wallStartedAt;
    return {
      content: clipped(finalMessage || "Codex returned no text."),
      threadId: sessionId,
      turnId,
      isError: false,
      timing: {
        totalMs,
        firstResponseMs: firstEventMs,
        toolMs,
        toolCalls,
        inferenceMs: Math.max(0, totalMs - toolMs),
        inferenceEstimated: true,
      },
      verificationResults,
      reviewPublished,
      sessionModel,
      reasoningEffort: sessionReasoningEffort,
      usage: {
        costUsd: 0,
        tokens: turnUsage.totalTokens,
        ...turnUsage,
        updates: tokenUsageUpdates,
        source: "codex app-server thread/tokenUsage/updated",
      },
      steers,
    };
  } catch (error) {
    if (stopping) {
      await stopping.done;
      throw stoppedError();
    }
    if (error.modelOverloaded === undefined) error.modelOverloaded = isModelOverload(error.message || "");
    throw error;
  } finally {
    finished = true;
    clearTimeout(deadlineTimer);
    clearInterval(idleTimer);
    signal?.removeEventListener("abort", onAbort);
    if (stopping) await stopping.done;
    else await server.close({ graceMs: TERMINATE_GRACE_MS });
    activeCodexRuns.delete(run);
  }
}

async function runCodex({
  prompt,
  cwd,
  sandbox,
  approvalPolicy,
  config = {},
  model,
  fallbackModels,
  threadId,
  verificationCommands = [],
  onProgress,
  timeoutSeconds,
  idleTimeoutSeconds,
  signal = null,
}) {
  let configured;
  if (fallbackModels === undefined) {
    try {
      configured = loadConfiguredFallbackModels("codex");
    } catch (error) {
      configured = [];
      onProgress(`Ignoring invalid machine model-fallback policy: ${error.message}`);
    }
  } else {
    configured = normalizeFallbackModels(fallbackModels, "fallbackModels");
  }
  const machineModelPolicy = resolveModelRoute({
    provider: "codex",
    model,
    configuredModel: loadConfiguredCodexModel(),
    fallbackModels: configured,
  });
  configured = machineModelPolicy.fallbackModels;
  if (machineModelPolicy.blockedModels.length) {
    onProgress(`Machine model policy skipped ${machineModelPolicy.blockedModels.join(", ")}; using ${machineModelPolicy.model || "the provider-configured model"}.`);
  }
  const candidates = [machineModelPolicy.model || null, ...configured]
    .filter((candidate, index, values) => values.indexOf(candidate) === index);
  // One wall-clock limit for the whole call: turnTimeoutSeconds per permitted model
  // attempt, the same bound the collaboration broker uses for its own deadline.
  const turnLimit = timeoutSeconds === undefined ? null : {
    timeoutSeconds,
    attempts: candidates.length,
    budgetSeconds: timeoutSeconds * candidates.length,
    deadlineAt: Date.now() + timeoutSeconds * 1000 * candidates.length,
  };
  const attemptedModels = [];
  const originalThreadId = threadId || null;
  let activeThreadId = originalThreadId;
  let attemptPrompt = prompt;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const label = candidate || "configured default";
    attemptedModels.push(label);
    try {
      const result = await runCodexAttempt({
        prompt: attemptPrompt,
        cwd,
        sandbox,
        approvalPolicy,
        config,
        model: candidate,
        threadId: activeThreadId,
        verificationCommands,
        onProgress,
        turnLimit,
        idleTimeoutSeconds: idleTimeoutSeconds ?? IDLE_TIMEOUT_SECONDS,
        signal,
      });
      return {
        ...result,
        requestedModel: model || null,
        model: candidate,
        fallbackUsed: machineModelPolicy.source === "fallback" || index > 0,
        attemptedModels,
        modelFallbacks: configured,
        fallbackManagedBy: configured.length ? "bridge" : null,
        modelPolicy: machineModelPolicy,
      };
    } catch (error) {
      const next = candidates[index + 1];
      if (!error.modelOverloaded) throw error;
      if (next === undefined) {
        const suffix = configured.length
          ? `Codex model fallback chain exhausted: ${attemptedModels.join(" -> ")}.`
          : "No Codex model fallback was configured.";
        throw new Error(`${error.message}\n${suffix}`);
      }
      const nextLabel = next || "configured default";
      onProgress(`Codex model ${label} is overloaded; retrying with ${nextLabel} (${index + 1}/${candidates.length - 1}).`);
      // A newly-created failed thread may not contain the original user turn. Start a
      // fresh attempt in that case. For codex-reply, retain only the caller's established
      // thread and repeat the prompt so the fallback cannot silently lose the new ask.
      activeThreadId = originalThreadId;
      attemptPrompt = overloadRetryPrompt(prompt);
    }
  }
  throw new Error("Codex model fallback chain was empty.");
}

const server = new McpServer(
  { name: "codex-live-progress-bridge", version: "0.3.0" },
  { instructions: "Use codex for a new delegated turn and codex-reply with the returned threadId for continuation. Turns run through codex app-server; structured Codex lifecycle events are forwarded as progress notifications, and cancelling the call interrupts the running turn." },
);

const configSchema = z.record(z.string(), z.unknown()).default({});
const newTurnInput = {
  prompt: z.string().min(1),
  cwd: z.string().default("."),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).default("read-only"),
  "approval-policy": z.enum(["untrusted", "on-failure", "on-request", "never"]).default("never"),
  config: configSchema,
  model: z.string().min(1).optional(),
  fallbackModels: z.array(z.string().trim().min(1)).max(5).optional().describe(
    "Ordered models to try only when Codex reports that the current model is overloaded. Omit to use ~/.config/local-agent-bridge/model-fallbacks.json; pass [] to disable configured fallbacks.",
  ),
  verificationCommands: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  timeoutSeconds: z.number().int().min(1).max(14400).optional().describe(
    "Wall-clock limit for this turn per permitted model attempt. At the limit the bridge interrupts the Codex turn (turn/interrupt), ends the app-server, and returns a timeout error. Omit for no bridge-side limit.",
  ),
  idleTimeoutSeconds: z.number().int().min(1).max(14400).optional().describe(
    "Interrupt the turn when Codex sends no app-server event for this long while no tool is running. Every event renews it; a running command or tool suspends it. Default CODEX_BRIDGE_IDLE_TIMEOUT_SECONDS or 900.",
  ),
};

async function runWithProgress(input, extra, threadId) {
  const token = extra?._meta?.progressToken;
  let progress = 0;
  const notify = (message) => {
    if (token === undefined) return;
    progress += 1;
    extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress, message },
    }).catch(() => {});
  };
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    notify(`Codex is still working (${Math.round((Date.now() - startedAt) / 1000)}s heartbeat).`);
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await runCodex({
      prompt: input.prompt,
      cwd: input.cwd || ".",
      sandbox: input.sandbox || "read-only",
      approvalPolicy: input["approval-policy"] || "never",
      config: input.config,
      model: input.model,
      fallbackModels: input.fallbackModels,
      threadId,
      verificationCommands: input.verificationCommands || [],
      onProgress: notify,
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      signal: extra?.signal || null,
    });
  } finally {
    clearInterval(heartbeat);
  }
}

function toolResponse(result) {
  return {
    content: [{ type: "text", text: result.content }],
    structuredContent: result,
    isError: result.isError,
  };
}

server.registerTool("codex", {
  title: "Codex",
  description: "Start a Codex turn with live lifecycle progress.",
  inputSchema: newTurnInput,
}, async (input, extra) => toolResponse(await runWithProgress(input, extra)));

server.registerTool("codex-reply", {
  title: "Continue Codex",
  description: "Continue a Codex turn by threadId with live lifecycle progress. Re-pass the intended sandbox and approval policy; omitted continuation permissions fail closed to read-only and never.",
  inputSchema: {
    threadId: z.string().min(1),
    ...newTurnInput,
  },
}, async ({ threadId, ...input }, extra) => toolResponse(await runWithProgress(input, extra, threadId)));

server.registerTool("codex-steer", {
  title: "Steer running Codex turn",
  description: "Send a correction into the Codex turn that a codex or codex-reply call of this bridge is running (app-server turn/steer), without cancelling it. Fails when no turn is running.",
  inputSchema: {
    message: z.string().trim().min(1).max(20_000),
    threadId: z.string().min(1).optional().describe("Thread of the running turn; required only when this bridge runs more than one turn."),
  },
}, async ({ message, threadId }) => {
  const fail = (text) => ({ content: [{ type: "text", text }], structuredContent: { steered: false, error: text }, isError: true });
  const runs = [...activeCodexRuns].filter((run) => !threadId || run.threadId === threadId);
  if (!runs.length) {
    return fail(threadId
      ? `No Codex turn is running on thread ${threadId} in this bridge.`
      : "No Codex turn is running in this bridge; nothing to steer.");
  }
  if (runs.length > 1) return fail(`This bridge runs ${runs.length} Codex turns; pass threadId to choose one.`);
  try {
    const result = await runs[0].steer(message);
    return { content: [{ type: "text", text: `Steered Codex turn ${result.turnId}.` }], structuredContent: { steered: true, ...result } };
  } catch (error) {
    return fail(error.message);
  }
});

// Interrupt owned Codex turns and end their app-servers when the MCP client goes away
// (stdin closes, or SIGTERM/SIGINT/SIGHUP) instead of orphaning them, then exit.
let shuttingDown = false;
function shutdown(reason, exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (activeCodexRuns.size) logLine(`${reason}; stopping ${activeCodexRuns.size} running Codex turn(s).`);
  const stops = [...activeCodexRuns].map((run) => run.stop("disconnected"));
  Promise.allSettled(stops).then(() => {
    const exitWhenIdle = setInterval(() => {
      if (!activeCodexRuns.size) process.exit(exitCode);
    }, 50);
    exitWhenIdle.unref?.();
  });
  setTimeout(() => process.exit(exitCode), TERMINATE_GRACE_MS * 4 + 1_000).unref();
}
process.stdin.once("end", () => shutdown("MCP client closed stdin", 0));
process.once("SIGTERM", () => shutdown("Received SIGTERM", 143));
process.once("SIGINT", () => shutdown("Received SIGINT", 130));
process.once("SIGHUP", () => shutdown("Received SIGHUP", 129));

await server.connect(new StdioServerTransport());
