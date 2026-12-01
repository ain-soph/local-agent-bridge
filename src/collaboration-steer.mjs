// steer_collaboration: a mid-turn correction from the broker to the worker that owns a running
// collaboration. The broker and the worker are separate processes, so the request travels as
// files in <collaboration dir>/steer/<id>/:
//   req-<uuid>.json      written atomically by the broker
//   claimed-<uuid>.json  the worker claims a request by renaming it (exactly one side wins)
//   res-<uuid>.json      the worker's answer, written atomically
// A request the worker has not claimed when the broker gives up is withdrawn by the same rename
// race, so it is never delivered late; a claimed request is always answered.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collaborationDirectory } from "./collaboration-store.mjs";

const POLL_MS = 100;

export function steerDirectory(root, id) {
  if (!/^bridge-[0-9a-f-]+$/i.test(String(id))) throw new Error("Invalid collaboration ID.");
  return join(collaborationDirectory(root), "steer", id);
}

async function writeAtomic(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function waitForAnswer(file, deadline) {
  while (Date.now() < deadline) {
    try {
      const answer = JSON.parse(await readFile(file, "utf8"));
      await rm(file, { force: true });
      return answer;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await sleep(POLL_MS);
  }
  return null;
}

// Broker side. Resolves with the worker's answer ({ ok, ... } or { ok: false, error }).
export async function requestSteer({ root, id, message, timeoutMs = 30_000, claimedGraceMs = 60_000 }) {
  const directory = steerDirectory(root, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const requestId = randomUUID();
  const request = join(directory, `req-${requestId}.json`);
  const answer = join(directory, `res-${requestId}.json`);
  await writeAtomic(request, { requestId, message, requestedAt: new Date().toISOString() });
  const first = await waitForAnswer(answer, Date.now() + timeoutMs);
  if (first) return first;
  try {
    await rename(request, join(directory, `withdrawn-${requestId}.json`));
    await rm(join(directory, `withdrawn-${requestId}.json`), { force: true });
    return { ok: false, delivered: false, error: `The collaboration worker did not take the steering message within ${Math.round(timeoutMs / 1000)} s; it was withdrawn and not delivered.` };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // The worker claimed it at the last moment: its answer follows.
  const late = await waitForAnswer(answer, Date.now() + claimedGraceMs);
  return late || { ok: false, delivered: null, error: "The worker took the steering message but did not report whether Codex received it; inspect the collaboration events." };
}

// Worker side: claim every pending request (oldest first).
export async function takeSteerRequests({ root, id }) {
  const directory = steerDirectory(root, id);
  let names;
  try { names = await readdir(directory); } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const taken = [];
  for (const name of names.filter((value) => /^req-[0-9a-f-]+\.json$/.test(value)).sort()) {
    const requestId = name.slice(4, -5);
    const claimed = join(directory, `claimed-${requestId}.json`);
    try {
      await rename(join(directory, name), claimed);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    try {
      const request = JSON.parse(await readFile(claimed, "utf8"));
      taken.push({ requestId, message: String(request.message || ""), requestedAt: request.requestedAt || null });
    } catch {
      await answerSteer({ root, id, requestId, answer: { ok: false, delivered: false, error: "The steering request could not be read." } });
    }
  }
  return taken.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)));
}

export async function answerSteer({ root, id, requestId, answer }) {
  const directory = steerDirectory(root, id);
  await writeAtomic(join(directory, `res-${requestId}.json`), { requestId, answeredAt: new Date().toISOString(), ...answer });
  await rm(join(directory, `claimed-${requestId}.json`), { force: true });
}
