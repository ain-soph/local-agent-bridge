// Per-collaboration reasoning effort (start_collaboration reasoningEffort): request mapping,
// validation, identity stability, and the Codex/Claude adapters with fake providers.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { claudeToolRequest, codexToolRequest, CLAUDE_REASONING_EFFORTS, CODEX_REASONING_EFFORTS } from "../src/tool-requests.mjs";
import { collaborationIdentity, collaborationReuseCompatibility, COLLABORATION_REUSE_DIMENSIONS } from "../src/collaboration-identity.mjs";

const root = resolve(import.meta.dirname, "..");

// --- Request mapping and validation -------------------------------------------------------
assert.deepEqual([...CODEX_REASONING_EFFORTS], ["low", "medium", "high", "xhigh"]);
assert.deepEqual([...CLAUDE_REASONING_EFFORTS], ["low", "medium", "high", "xhigh", "max"]);

const codexBase = { prompt: "p", cwd: root, mode: "review" };
const codexDefault = codexToolRequest(codexBase);
assert.equal("model_reasoning_effort" in codexDefault.arguments.config, false, "no override keeps the configured effort");
const codexXhigh = codexToolRequest({ ...codexBase, model: "gpt-test", fallbackModels: ["gpt-fallback"], reasoningEffort: "xhigh" });
assert.equal(codexXhigh.name, "codex");
assert.equal(codexXhigh.arguments.config.model_reasoning_effort, "xhigh");
assert.equal(codexXhigh.arguments.model, "gpt-test");
const codexReply = codexToolRequest({ ...codexBase, sessionId: "thread-1", reasoningEffort: "low" });
assert.equal(codexReply.name, "codex-reply");
assert.equal(codexReply.arguments.config.model_reasoning_effort, "low");
const codexWork = codexToolRequest({ ...codexBase, mode: "work", permissionProfile: "yolo", reasoningEffort: "high" });
assert.equal(codexWork.arguments.config.model_reasoning_effort, "high");
assert.throws(() => codexToolRequest({ ...codexBase, reasoningEffort: "max" }), /Codex reasoning effort must be one of low, medium, high, xhigh/);
assert.throws(() => codexToolRequest({ ...codexBase, reasoningEffort: "high\nnotify = 1" }), /Codex reasoning effort/);

const claudeBase = { prompt: "p", cwd: root, mode: "review" };
assert.equal("effort" in claudeToolRequest(claudeBase).arguments, false);
assert.equal(claudeToolRequest({ ...claudeBase, reasoningEffort: "max" }).arguments.effort, "max");
assert.equal(claudeToolRequest({ ...claudeBase, sessionId: "s", reasoningEffort: "low" }).arguments.effort, "low");
assert.throws(() => claudeToolRequest({ ...claudeBase, reasoningEffort: "minimal" }), /Claude reasoning effort must be one of/);

// --- Identity: no override keeps pre-existing hashes; an override is a reuse dimension ----
assert.ok(COLLABORATION_REUSE_DIMENSIONS.includes("reasoningEffort"));
const identityBase = {
  workspace: "/tmp/effort-identity",
  mode: "review",
  resumeKey: "effort-identity-fixture",
  agents: ["codex", "claude"],
  models: { codex: "gpt-test" },
  modelFallbacks: { codex: ["gpt-fallback"] },
};
// Hash computed by the bridge before reasoningEffort existed (e392e63): live resumeKey lanes must still match.
const legacyIdentity = "8ec601c1f9c90c22e2c7bd313a0dcf251ff7e052f80391fa42f269a353930767";
assert.equal(collaborationIdentity(identityBase), legacyIdentity);
assert.equal(collaborationIdentity({ ...identityBase, reasoningEffort: {} }), legacyIdentity);
const xhighIdentity = collaborationIdentity({ ...identityBase, reasoningEffort: { codex: "xhigh" } });
assert.notEqual(xhighIdentity, legacyIdentity);
assert.notEqual(xhighIdentity, collaborationIdentity({ ...identityBase, reasoningEffort: { codex: "high" } }));
assert.deepEqual(collaborationReuseCompatibility({ ...identityBase, reasoningEffort: { codex: "xhigh" } }).reasoningEffort, { codex: "xhigh" });
assert.deepEqual(collaborationReuseCompatibility(identityBase).reasoningEffort, {});

// --- Codex adapter: thread config override on every attempt, effective effort reported ----
const temporary = await mkdtemp(join(tmpdir(), "reasoning-effort-test-"));
const fakeCodex = join(temporary, "codex");
const argsFile = join(temporary, "args.jsonl");
await writeFile(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${resolve(root, "scripts/fixtures/fake-codex-progress.mjs")}" "$@"\n`);
await chmod(fakeCodex, 0o700);
const requests = async () => (await readFile(argsFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
const opened = (entries) => entries.filter((entry) => entry.method === "thread/start" || entry.method === "thread/resume");

const codexClient = new Client({ name: "reasoning-effort-codex-test", version: "1" });
const claudeClient = new Client({ name: "reasoning-effort-claude-test", version: "1" });
try {
  await codexClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "src/codex-bridge.mjs")],
    cwd: root,
    stderr: "pipe",
    env: {
      ...process.env,
      CODEX_BRIDGE_CODEX_BIN: fakeCodex,
      BRIDGE_WORKSPACE_ROOT: root,
      FAKE_CODEX_ARGS_FILE: argsFile,
      FAKE_CODEX_OVERLOAD_MODELS: "gpt-test",
      FAKE_CODEX_DEFAULT_EFFORT: "medium",
    },
  }));

  // The preferred model is overloaded: the fallback attempt must carry the same effort.
  const request = codexToolRequest({ ...codexBase, model: "gpt-test", fallbackModels: ["gpt-fallback"], reasoningEffort: "xhigh" });
  const progress = [];
  const xhigh = await codexClient.callTool({ ...request, _meta: { progressToken: "effort-xhigh" } }, undefined, {
    timeout: 15_000,
    onprogress: (entry) => progress.push(entry.message),
  });
  assert.notEqual(xhigh.isError, true, xhigh.content?.[0]?.text);
  assert.deepEqual(xhigh.structuredContent.attemptedModels, ["gpt-test", "gpt-fallback"]);
  assert.equal(xhigh.structuredContent.model, "gpt-fallback");
  assert.equal(xhigh.structuredContent.reasoningEffort, "xhigh");
  assert.equal(xhigh.structuredContent.sessionModel, "gpt-fallback");
  const xhighOpens = opened(await requests());
  assert.equal(xhighOpens.length, 2);
  for (const entry of xhighOpens) {
    assert.equal(entry.method, "thread/start");
    assert.equal(entry.params.config.model_reasoning_effort, "xhigh");
  }
  assert.ok(progress.some((message) => /reasoning effort xhigh/.test(message)), progress.join("\n"));

  // A continuation passes the override again on thread/resume.
  const reply = await codexClient.callTool(codexToolRequest({
    ...codexBase, sessionId: xhigh.structuredContent.threadId, model: "gpt-fallback", fallbackModels: [], reasoningEffort: "xhigh",
  }), undefined, { timeout: 15_000 });
  assert.notEqual(reply.isError, true, reply.content?.[0]?.text);
  const resumed = opened(await requests()).at(-1);
  assert.equal(resumed.method, "thread/resume");
  assert.equal(resumed.params.config.model_reasoning_effort, "xhigh");
  assert.equal(reply.structuredContent.reasoningEffort, "xhigh");

  // No override: no config key, Codex keeps its configured effort.
  const plain = await codexClient.callTool(codexToolRequest({ ...codexBase, model: "gpt-fallback", fallbackModels: [] }), undefined, { timeout: 15_000 });
  assert.notEqual(plain.isError, true, plain.content?.[0]?.text);
  const plainOpen = opened(await requests()).at(-1);
  assert.equal(plainOpen.params.config?.model_reasoning_effort, undefined);
  assert.equal(plain.structuredContent.reasoningEffort, "medium");

  // --- Claude adapter: --effort and an overriding CLAUDE_CODE_EFFORT_LEVEL ----------------
  await claudeClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "src/claude-bridge.mjs")],
    cwd: root,
    stderr: "pipe",
    env: {
      ...process.env,
      CLAUDE_BIN: resolve(root, "scripts/fake-claude.mjs"),
      CLAUDE_CODE_EFFORT_LEVEL: "high",
      BRIDGE_WORKSPACE_ROOT: root,
    },
  }));
  const claudeXhigh = await claudeClient.callTool(claudeToolRequest({ ...claudeBase, reasoningEffort: "xhigh" }), undefined, { timeout: 15_000 });
  assert.notEqual(claudeXhigh.isError, true, claudeXhigh.content?.[0]?.text);
  const xhighEcho = JSON.parse(claudeXhigh.structuredContent.result);
  assert.equal(xhighEcho.args[xhighEcho.args.indexOf("--effort") + 1], "xhigh");
  assert.equal(xhighEcho.effortEnv, "xhigh");
  assert.equal(claudeXhigh.structuredContent.reasoningEffort, "xhigh");
  const claudePlain = await claudeClient.callTool(claudeToolRequest(claudeBase), undefined, { timeout: 15_000 });
  const plainEcho = JSON.parse(claudePlain.structuredContent.result);
  assert.equal(plainEcho.args.includes("--effort"), false);
  assert.equal(plainEcho.effortEnv, "high", "without an override the inherited effort stays");
  assert.equal(claudePlain.structuredContent.reasoningEffort, null);
  const rejected = await claudeClient.callTool({ name: "ask_claude", arguments: { ...claudeBase, effort: "minimal" } }, undefined, { timeout: 15_000 });
  assert.equal(rejected.isError, true);
} finally {
  await Promise.allSettled([codexClient.close(), claudeClient.close()]);
  await rm(temporary, { recursive: true, force: true });
}

console.log("Reasoning effort tests passed.");
