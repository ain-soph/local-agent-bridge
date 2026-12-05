// Shared engine for fake `codex app-server --stdio` fixtures: newline-delimited JSON-RPC
// on stdin/stdout, with the subset of the protocol the bridge uses (initialize, thread/start,
// thread/resume, turn/start, turn/steer, turn/interrupt). A fixture supplies runTurn(turn) to script the
// turn's notifications. No model, no network, no real commands.

import { appendFileSync } from "node:fs";

export function runFakeCodex({ runTurn, version = "fake-codex 1.0.0", threadIdFor = () => "11111111-1111-4111-8111-111111111111" }) {
  const args = process.argv.slice(2);
  if (args[0] === "--version") {
    process.stdout.write(`${version}\n`);
    process.exit(0);
  }
  if (args.includes("--help")) {
    process.stdout.write(args[0] === "app-server"
      ? "Usage: codex app-server [OPTIONS]\n  -c, --config <key=value>\n      --listen <URL>  stdio:// (default)\n      --stdio  Use stdio as the transport\n"
      : "Usage: codex [OPTIONS] [COMMAND]\n  app-server  Run the app server\n");
    process.exit(0);
  }
  const recordFile = process.env.FAKE_CODEX_RECORD_FILE || null;
  const argsFile = process.env.FAKE_CODEX_ARGS_FILE || null;
  const record = (entry) => {
    if (recordFile) appendFileSync(recordFile, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`);
  };
  const logRequest = (method, params) => {
    if (argsFile) appendFileSync(argsFile, `${JSON.stringify({ pid: process.pid, argv: args, method, params })}\n`);
  };
  if (args[0] !== "app-server" || !args.includes("--stdio")) {
    process.stderr.write(`fake codex: unsupported invocation ${JSON.stringify(args)}\n`);
    process.exit(2);
  }

  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const emit = (method, params) => write({ method, params });
  const threads = new Map();
  let turnCounter = 0;
  let activeTurn = null;
  record({ event: "started", codexHome: process.env.CODEX_HOME || null, bridgeActive: process.env.CODEX_BRIDGE_ACTIVE || null });

  process.on("SIGTERM", () => {
    record({ event: "SIGTERM" });
    if (process.env.FAKE_CODEX_IGNORE_SIGTERM === "1") return;
    // A cooperative Codex finishes its own shutdown, then exits with 143.
    process.exit(143);
  });
  // Hard cap so an orphaned fixture never outlives the test by much.
  setTimeout(() => process.exit(3), Math.max(Number(process.env.FAKE_CODEX_TURN_MS || 1_000), 1_000) + 30_000).unref();

  function finishTurn(turn, status, error = null) {
    if (turn.done) return;
    turn.done = true;
    for (const timer of turn.timers) clearTimeout(timer), clearInterval(timer);
    if (activeTurn === turn) activeTurn = null;
    emit("turn/completed", {
      threadId: turn.threadId,
      turn: { id: turn.id, items: [], status, error },
    });
  }

  function handle(message) {
    const { id, method, params = {} } = message;
    if (method === undefined) return;
    logRequest(method, params);
    if (method === "initialized") return;
    if (method === "initialize") {
      write({ id, result: { userAgent: "fake-codex", codexHome: "/fake", platformFamily: "unix", platformOs: "macos" } });
      return;
    }
    if (method === "thread/start" || method === "thread/resume") {
      const threadId = method === "thread/resume" ? params.threadId : threadIdFor(params);
      threads.set(threadId, { model: params.model || "default", params });
      const thread = { id: threadId, cwd: params.cwd || null, turns: [] };
      // Like Codex: the effort comes from a config override, else the delegated config.toml (FAKE_CODEX_DEFAULT_EFFORT).
      const reasoningEffort = params.config?.model_reasoning_effort || process.env.FAKE_CODEX_DEFAULT_EFFORT || "medium";
      write({ id, result: { thread, model: params.model || "default", reasoningEffort, modelProvider: "fake", cwd: params.cwd || "/", approvalPolicy: params.approvalPolicy || "never", approvalsReviewer: "user", sandbox: { type: "readOnly" } } });
      emit("thread/started", { thread });
      // Like Codex, a resumed thread replays its cumulative token usage under the previous turn.
      const replayTotal = Number(process.env.FAKE_CODEX_RESUME_TOTAL_TOKENS || 0);
      if (method === "thread/resume" && replayTotal > 0) {
        const total = { totalTokens: replayTotal, inputTokens: replayTotal - 100, cachedInputTokens: Math.floor(replayTotal / 2), cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 40 };
        emit("thread/tokenUsage/updated", { threadId, turnId: "previous-turn", tokenUsage: { total, last: total, modelContextWindow: 258400 } });
      }
      return;
    }
    if (method === "turn/start") {
      const thread = threads.get(params.threadId);
      if (!thread) {
        write({ id, error: { code: -32600, message: `thread not found: ${params.threadId}` } });
        return;
      }
      turnCounter += 1;
      const turn = {
        id: `turn-${turnCounter}`,
        threadId: params.threadId,
        prompt: params.input?.find((input) => input.type === "text")?.text || "",
        model: params.model || thread.model,
        threadParams: thread.params,
        timers: [],
        done: false,
        interruptHandlers: [],
        steerHandlers: [],
      };
      activeTurn = turn;
      write({ id, result: { turn: { id: turn.id, items: [], status: "inProgress", error: null } } });
      emit("turn/started", { threadId: turn.threadId, turn: { id: turn.id, items: [], status: "inProgress", error: null } });
      const context = {
        ...turn,
        emit: (notificationMethod, notificationParams) => {
          if (!turn.done) emit(notificationMethod, { threadId: turn.threadId, turnId: turn.id, ...notificationParams });
        },
        item: (phase, item) => {
          if (!turn.done) emit(`item/${phase}`, { threadId: turn.threadId, turnId: turn.id, item, [phase === "started" ? "startedAtMs" : "completedAtMs"]: Date.now() });
        },
        after: (ms, fn) => { const timer = setTimeout(fn, ms); turn.timers.push(timer); return timer; },
        every: (ms, fn) => { const timer = setInterval(fn, ms); turn.timers.push(timer); return timer; },
        complete: (status = "completed", error = null) => finishTurn(turn, status, error),
        onInterrupt: (handler) => turn.interruptHandlers.push(handler),
        onSteer: (handler) => turn.steerHandlers.push(handler),
        record,
        get done() { return turn.done; },
      };
      runTurn(context);
      return;
    }
    if (method === "turn/steer") {
      const text = params.input?.find((input) => input.type === "text")?.text || "";
      record({ event: "steer", turnId: params.expectedTurnId, text });
      const turn = activeTurn;
      if (!turn || turn.id !== params.expectedTurnId) {
        write({ id, error: { code: -32600, message: `no active turn ${params.expectedTurnId}` } });
        return;
      }
      write({ id, result: { turnId: turn.id } });
      for (const handler of turn.steerHandlers) handler(text);
      return;
    }
    if (method === "turn/interrupt") {
      record({ event: "interrupt", turnId: params.turnId });
      write({ id, result: {} });
      const turn = activeTurn && activeTurn.id === params.turnId ? activeTurn : null;
      if (!turn || process.env.FAKE_CODEX_IGNORE_INTERRUPT === "1") return;
      for (const handler of turn.interruptHandlers) handler();
      finishTurn(turn, "interrupted");
      return;
    }
    if (id !== undefined) write({ id, error: { code: -32601, message: `fake codex does not implement ${method}` } });
  }

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try { handle(JSON.parse(line)); } catch (error) { process.stderr.write(`fake codex: ${error.message}\n`); }
    }
  });
  process.stdin.on("end", () => {
    record({ event: "eof" });
    if (process.env.FAKE_CODEX_IGNORE_EOF === "1") return;
    process.exit(0);
  });
  return { record };
}
