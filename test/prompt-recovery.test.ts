import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createDelivery } from "../src/delivery.js";
import { registerPromptHook } from "../src/prompt-hook.js";
import { caller } from "./core-fixtures.js";
import { events, flush } from "./event-runtime.js";

function setup() {
  const f = events();
  type Hook = (event: object, context: object) => Promise<{ prependContext: string } | undefined>;
  const hooks = new Map<string, Hook>();
  let settle!: (event: object) => Promise<void>;
  let dispose!: () => Promise<void>;
  const api = { ...f.api,
    lifecycle: { onDispose(cleanup: typeof dispose) { dispose = cleanup; } },
    on(name: string, hook: Hook) { hooks.set(name, hook); },
    agent: { events: { registerAgentEventSubscription({ handle }: { handle: typeof settle }) { settle = handle; } } },
  } as unknown as OpenClawPluginApi;
  registerPromptHook(api, { decisions: f.decisions, delivery: createDelivery(api, { decisions: f.decisions }) });
  async function build(runId: string, hookInvocation?: object) {
    return (await hooks.get("before_prompt_build")!({}, { ...caller, runId, hookInvocation }))?.prependContext;
  }
  const finish = (runId: string, data: object, patch = {}) => settle({ ...caller, runId, ...patch, data });
  const end = (reason: string, patch = {}) => hooks.get("session_end")!({ ...caller, reason, ...patch }, {});
  async function claim(key: string, notice = false) {
    const row = await f.answer(key, notice ? "new" : "non-blocking");
    const promptClaim = { batchId: "legacy", runId: "run", expiresAt: f.now() + 60_000,
      answerRevision: 1, context: "Previously frozen answer text" };
    return f.decisions.setDelivery(row.id, row.revision, notice
      ? { state: "sent", channel: "new-session", answerRevision: 1, newSessionKey: "agent:main:started" }
      : { state: "in-prompt", channel: "prompt", answerRevision: 1, batchId: "legacy", runId: "run" }, promptClaim);
  }
  return { ...f, build, finish, end, claim, dispose: () => dispose() };
}

const success = { phase: "end", executionSettled: true };

test("startup batches old queued, uncertain, orphaned and abandoned prompt rows but never resends sent answers", async () => {
  const f = setup();
  await f.answer("unassigned", "non-blocking");
  for (const state of ["queued", "uncertain", "in-prompt", "sent"] as const) {
    const row = await f.answer(state, "non-blocking");
    await f.decisions.setDelivery(row.id, row.revision, { state, channel: "prompt", batchId: "old", answerRevision: 1 });
  }
  await f.claim("abandoned");
  await f.claim("started", true);
  assert.equal(await f.build("run"), undefined);
  const service = await f.restart();
  await service.fire();
  assert.equal(f.calls.length, 1);
  const [event] = f.calls;
  assert.equal(event.options.presentation, "internal");
  const answers = [...event.text.matchAll(/^- (D-\d+) /gm)].map((match) => match[1]);
  assert.deepEqual(answers, ["D-1", "D-2", "D-3", "D-4", "D-6", "D-7"]);
  const records = [...event.text.matchAll(/^Knowledge record: (.+)$/gm)].map((match) => JSON.parse(match[1]).id);
  assert.deepEqual(records, ["D-1", "D-2", "D-3", "D-4", "D-6"]);
  assert.doesNotMatch(event.text, /Previously frozen/);
  assert.match(event.text, /started a new session: agent:main:started/);
  assert.equal((await f.get("D-6")).promptClaim, undefined);
  event.accept();
  event.settle();
  await flush();
  assert.equal((await f.get("D-7")).delivery.sourceNotified, true);
  assert.equal((await f.get("D-5")).delivery.channel, "prompt");
  await service.stop();
  const next = await f.restart();
  await next.fire();
  assert.equal(f.calls.length, 1);
  await next.stop();
});

test("a live legacy claim settles only for its matching terminal run, without injecting it again", async () => {
  const f = setup();
  const a = await f.claim("live");
  const b = await f.claim("started", true);
  f.contexts.set("run", "legacy");
  const service = await f.start();
  await service.fire(60_000);
  assert.equal(await f.build("run"), undefined);
  await f.finish("run", { phase: "error" });
  await f.finish("run", { ...success, yielded: true, livenessState: "paused", stopReason: "end_turn" });
  await f.finish("run", success, { sessionId: "other" });
  await f.finish("run", success, { sessionKey: "other" });
  await f.finish("other", success);
  assert.equal((await f.get(a.id)).delivery.state, "in-prompt");
  await f.finish("run", success);
  assert.equal((await f.get(a.id)).delivery.state, "sent");
  assert.equal((await f.get(b.id)).delivery.sourceNotified, true);
  await service.fire();
  assert.equal(f.calls.length, 0);
  await service.stop();
});

for (const outcome of ["error", "cancelled", "expired"]) {
  test(`a live legacy claim that becomes ${outcome} wakes the session by event`, async () => {
    const f = setup();
    await f.claim("live");
    await f.claim("started", true);
    f.contexts.set("run", "legacy");
    const service = await f.start();
    await service.fire();
    assert.equal(f.calls.length, 0);
    f.contexts.clear();
    if (outcome === "expired") await service.fire(60_000);
    else await f.finish("run", { ...success, phase: outcome === "error" ? "error" : "end", aborted: true });
    await service.fire();
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0].text, /D-1 .*\n- D-2 .*started a new session/);
    await service.stop();
  });
}

test("a missing source retires claims instead of offering them again on recovery", async () => {
  const f = setup();
  await f.claim("one");
  await f.claim("two", true);
  f.sessions.clear();
  const service = await f.restart();
  await service.fire();
  await f.finish("run", success);
  assert.equal((await f.get("D-1")).delivery.state, "undeliverable");
  assert.equal((await f.get("D-2")).delivery.sourceRetired, true);
  assert.equal(f.calls.length, 0);
  await service.stop();
});

for (const reason of ["idle", "daily", "compaction", "reset", "deleted", "new"]) {
  test(`${reason} retires only the ended physical session, including accepted and in-prompt work`, async () => {
    const f = setup();
    await f.claim("one");
    await f.answer("two");
    const row = await f.get("D-2");
    await f.decisions.setDelivery(row.id, row.revision, { state: "sent", awaitingSettlement: true, channel: "event" });
    await f.add("open");
    await f.add("new", { ...caller, sessionId: "next" });
    await f.end("restart");
    await f.end("shutdown");
    await f.end("compaction", { nextSessionId: caller.sessionId });
    assert.equal((await f.get("D-3")).status, "open");
    await f.end(reason, reason === "compaction" ? { nextSessionId: "next" } : {});
    await f.finish("run", success);
    assert.equal((await f.get("D-1")).delivery.state, "undeliverable");
    assert.equal((await f.get("D-2")).delivery.state, "undeliverable");
    assert.equal((await f.get("D-2")).delivery.awaitingSettlement, undefined);
    assert.equal((await f.get("D-3")).status, "withdrawn");
    assert.equal((await f.get("D-4")).status, "open");
  });
}

test("a late legacy terminal event cannot settle a correction", async () => {
  const f = setup();
  const row = await f.claim("original");
  const change = await f.decisions.answer(row.id, row.revision, { kind: "text", text: "updated" });
  const replacement = await f.decisions.commit(row.id, change.pending!.opId);
  assert.equal(replacement.delivery.correction, true);
  await f.finish("run", success);
  assert.deepEqual((await f.get(row.id)).delivery, replacement.delivery);
  assert.equal((await f.get(row.id)).promptClaim, undefined);
});

test("disposal joins an outstanding open-decision read", async () => {
  const f = setup();
  await f.add("open");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const list = f.decisions.list;
  f.decisions.list = async (...args) => { await gate; return list(...args); };
  const building = f.build("run");
  await flush();
  let disposed = false;
  const disposing = f.dispose().then(() => { disposed = true; });
  await flush();
  assert.equal(disposed, false);
  release();
  assert.match((await building)!, /D-1/);
  await disposing;
});

test("a legacy claim from a yielded turn is resent once, marked as a possible repeat", async () => {
  const f = setup();
  await f.claim("yielded");
  await f.answer("fresh", "non-blocking");
  await f.finish("run", { ...success, yielded: true, livenessState: "paused", stopReason: "end_turn" });
  const service = await f.restart();
  await service.fire();
  assert.equal(f.calls.length, 1);
  const lines = f.calls[0].text.split("\n");
  assert.match(lines.find((line) => line.startsWith("- D-1"))!, /may have reached you in an earlier turn/);
  assert.doesNotMatch(lines.find((line) => line.startsWith("- D-2"))!, /earlier turn/);
  f.calls[0].accept();
  f.calls[0].settle();
  await flush();
  assert.equal((await f.get("D-1")).delivery.state, "sent");
  await service.stop();
});
