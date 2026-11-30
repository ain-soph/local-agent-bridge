// Minimal client for `codex app-server --stdio`: newline-delimited JSON-RPC 2.0 over the
// child's stdin/stdout. One client owns one app-server process; close() ends it (stdin EOF,
// then SIGTERM, then SIGKILL), so no process outlives its client.

import { spawn } from "node:child_process";

const STDERR_TAIL_CHARS = 4_000;

export class CodexAppServerError extends Error {
  constructor(message, { code = null, data = null, method = null } = {}) {
    super(message);
    this.name = "CodexAppServerError";
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

function waitForExit(child, exited, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    exited.then(() => { clearTimeout(timer); resolve(true); });
  });
}

export class CodexAppServer {
  constructor({
    binary,
    args = ["app-server", "--stdio"],
    cwd,
    env = process.env,
    clientInfo = { name: "codex-live-progress-bridge", title: "Codex live progress bridge", version: "0.3.0" },
    onNotification = () => {},
    onServerRequest = null,
    spawnImpl = spawn,
  }) {
    this.clientInfo = clientInfo;
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closing = false;
    this.exitInfo = null;
    this.child = spawnImpl(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.pid = this.child.pid;
    this.exited = new Promise((resolve) => {
      let spawnError = null;
      this.child.on("error", (error) => {
        spawnError = error;
        // A failed spawn emits no exit event; settle here.
        if (this.child.pid === undefined) this.#onExit({ code: null, signal: null, error });
      });
      this.child.on("close", (code, signal) => this.#onExit({ code, signal, error: spawnError }));
      this.resolveExit = resolve;
    });
    let buffer = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        this.#consume(line);
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-STDERR_TAIL_CHARS);
    });
    // Writing to a pipe whose reader already exited raises EPIPE; the exit handler reports it.
    this.child.stdin.on("error", () => {});
  }

  get running() {
    return this.exitInfo === null;
  }

  stderrTail(maximum = 1_000) {
    return this.stderr.trim().slice(-maximum);
  }

  #onExit(info) {
    if (this.exitInfo) return;
    this.exitInfo = info;
    const detail = this.stderrTail(600);
    const how = info.error ? info.error.message : `exit ${info.code ?? info.signal}`;
    for (const { reject, method } of this.pending.values()) {
      reject(new CodexAppServerError(
        `Codex app-server ended (${how}) before answering ${method}.${detail ? ` ${detail}` : ""}`,
        { method },
      ));
    }
    this.pending.clear();
    this.resolveExit(info);
  }

  #write(message) {
    if (!this.running || this.child.stdin.destroyed || this.child.stdin.writableEnded) return false;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  #consume(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === "string") {
      this.#answerServerRequest(message);
      return;
    }
    if (hasId) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new CodexAppServerError(
          `Codex ${pending.method} failed: ${message.error.message || JSON.stringify(message.error)}`,
          { code: message.error.code ?? null, data: message.error.data ?? null, method: pending.method },
        ));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === "string") {
      try { this.onNotification(message.method, message.params || {}); } catch {}
    }
  }

  async #answerServerRequest(message) {
    // Delegated turns have no interactive user. The bridge runs with approval policy "never",
    // so Codex should not ask; any request that still arrives is refused rather than left
    // pending, which would stall the turn.
    let reply;
    try {
      const result = this.onServerRequest ? await this.onServerRequest(message.method, message.params || {}) : undefined;
      reply = result === undefined
        ? { id: message.id, error: { code: -32601, message: `The bridge does not answer ${message.method}: delegated turns have no interactive user.` } }
        : { id: message.id, result };
    } catch (error) {
      reply = { id: message.id, error: { code: -32603, message: error.message } };
    }
    this.#write(reply);
  }

  request(method, params = {}, { timeoutMs = 0 } = {}) {
    if (!this.running) {
      return Promise.reject(new CodexAppServerError(`Codex app-server is not running; cannot send ${method}.`, { method }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new CodexAppServerError(`Codex ${method} did not answer within ${timeoutMs} ms.`, { method }));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      if (!this.#write({ id, method, params })) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new CodexAppServerError(`Codex app-server closed its input; cannot send ${method}.`, { method }));
      }
    });
  }

  notify(method, params) {
    return this.#write(params === undefined ? { method } : { method, params });
  }

  async initialize({ timeoutMs = 60_000 } = {}) {
    const result = await this.request("initialize", {
      clientInfo: this.clientInfo,
      capabilities: { experimentalApi: true },
    }, { timeoutMs });
    this.notify("initialized");
    return result;
  }

  // End the app-server: close stdin (it exits on EOF), then SIGTERM after graceMs, then
  // SIGKILL after another graceMs. Resolves with what it took.
  async close({ graceMs = 10_000 } = {}) {
    const steps = [];
    if (this.running && !this.closing) {
      this.closing = true;
      try { this.child.stdin.end(); } catch {}
      steps.push("closed its stdin");
      if (!await waitForExit(this.child, this.exited, graceMs)) {
        steps.push("SIGTERM");
        this.child.kill("SIGTERM");
        if (!await waitForExit(this.child, this.exited, graceMs)) {
          steps.push("SIGKILL");
          this.child.kill("SIGKILL");
        }
      }
    }
    const info = await this.exited;
    return { ...info, steps };
  }
}
