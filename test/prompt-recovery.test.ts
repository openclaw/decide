import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createDecisionsWithStore } from "../src/decisions.js";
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
  function register(decisions = f.decisions) {
    registerPromptHook(api, { decisions, delivery: createDelivery(api, { decisions }) });
  }
  register();
  async function build(runId: string, hookInvocation?: object) {
    return (await hooks.get("before_prompt_build")!({}, { ...caller, runId, hookInvocation }))?.prependContext;
  }
  const finish = (runId: string, data: object, patch = {}) => settle({ ...caller, runId, ...patch, data });
  const end = (reason: string, patch = {}) => hooks.get("session_end")!({ ...caller, reason, ...patch }, {});
  async function both() {
    await f.answer("passive", "passive");
    await f.answer("started", "new");
    const service = await f.start();
    await service.fire();
    f.calls[0].accept();
    f.calls[0].settle();
    await flush();
    await service.stop();
  }
  return { ...f, build, finish, end, both, dispose: () => dispose(), handover: () => register(createDecisionsWithStore(f.store, { now: f.now })) };
}

const success = { phase: "end", executionSettled: true };

test("claims survive handover, replay exactly, ignore attempts and settle only the matching run and session", async () => {
  const f = setup();
  await f.both();
  const [first, repeat] = await Promise.all([f.build("run"), f.build("run")]);
  assert.match(first!, /passive[\s\S]*started new sessions/);
  assert.equal(repeat, first);
  const a = await f.get("D-1");
  const b = await f.get("D-2");
  assert.equal(a.promptClaim!.batchId, b.promptClaim!.batchId);
  assert.notEqual(b.promptClaim!.batchId, b.delivery.batchId);
  assert.equal(b.delivery.sourceNotified, undefined);
  await f.finish("run", { phase: "error" });
  await f.finish("run", { phase: "end" });
  await f.finish("run", { ...success, yielded: true, livenessState: "paused", stopReason: "end_turn" });
  await f.finish("run", success, { sessionId: "other" });
  await f.finish("run", success, { sessionKey: "other" });
  await f.finish("run", success, { sessionKey: undefined });
  f.contexts.clear();
  f.handover();
  const next = await f.restart();
  await next.fire();
  assert.equal(await f.build("other"), undefined);
  await f.answer("later", "passive");
  await f.add("open");
  assert.equal(await f.build("run"), first);
  await f.finish("run", success);
  assert.equal((await f.get("D-1")).delivery.state, "sent");
  assert.equal((await f.get("D-2")).delivery.sourceNotified, true);
  assert.doesNotMatch((await f.build("next"))!, /D-[12] /);
  await next.stop();
});

for (const phase of ["error", "end"]) {
  test(`terminal ${phase} with cancellation releases both answers and notices`, async () => {
    const f = setup();
    await f.both();
    const first = await f.build("run");
    await f.finish("run", { phase, executionSettled: true, aborted: true });
    assert.equal((await f.get("D-1")).delivery.state, "uncertain");
    assert.equal((await f.get("D-2")).delivery.sourceNotified, undefined);
    assert.equal(await f.build("new"), first);
    await f.finish("run", success);
    assert.equal((await f.get("D-2")).promptClaim!.runId, "new");
  });
}

for (const at of [1, 2]) {
  test(`hook expiring during claim ${at} rolls back every new reservation`, async () => {
    const f = setup();
    await f.both();
    let count = 0;
    const off = f.decisions.onChange(({ decision }) => { if (decision.promptClaim) count++; });
    await assert.rejects(f.build("stale", { assertActive() { if (count >= at) throw new Error("expired"); } }), /expired/);
    off();
    await f.finish("stale", success);
    assert.equal((await f.get("D-1")).promptClaim, undefined);
    assert.equal((await f.get("D-2")).promptClaim, undefined);
    assert.match((await f.build("valid"))!, /passive[\s\S]*started new sessions/);
  });
}

test("recovery keeps live claims past expiry; abandoned claims become available together", async () => {
  const f = setup();
  await f.both();
  const first = await f.build("run");
  f.clock.time = (await f.get("D-1")).promptClaim!.expiresAt;
  let service = await f.restart();
  await service.fire();
  assert.equal(await f.build("other"), undefined);
  await service.stop();
  f.contexts.clear();
  service = await f.restart();
  await service.fire();
  assert.equal((await f.get("D-1")).delivery.state, "uncertain");
  assert.equal(await f.build("new"), first);
  await service.stop();
});

test("a missing source retires claims instead of offering them again on recovery", async () => {
  const f = setup();
  await f.both();
  await f.build("run");
  f.sessions.clear();
  const service = await f.restart();
  await service.fire();
  await f.finish("run", success);
  assert.equal((await f.get("D-1")).delivery.state, "undeliverable");
  assert.equal((await f.get("D-2")).delivery.sourceRetired, true);
  assert.equal(await f.build("new"), undefined);
  await service.stop();
});

for (const reason of ["idle", "daily", "compaction", "reset", "deleted", "new"]) {
  test(`${reason} retires only the ended physical session, including accepted and in-prompt work`, async () => {
    const f = setup();
    await f.answer("one", "passive");
    await f.build("run");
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

test("a correction cannot rewrite an in-flight prompt, and its receipt is not the old run's", async () => {
  const f = setup();
  await f.answer("original", "passive");
  const context = await f.build("run");
  const row = await f.get("D-1");
  const change = await f.decisions.answer(row.id, row.revision, { kind: "text", text: "updated" });
  const replacement = await f.decisions.commit(row.id, change.pending!.opId);
  assert.equal(replacement.delivery.correction, true);
  f.handover();
  assert.equal(await f.build("run"), context);
  await f.finish("run", success);
  assert.deepEqual((await f.get(row.id)).delivery, replacement.delivery);
  assert.equal((await f.get(row.id)).promptClaim, undefined);
});

test("disposal joins a pending prompt write before a new generation replays the claim", async () => {
  const f = setup();
  await f.answer("original", "passive");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const setDelivery = f.decisions.setDelivery;
  f.decisions.setDelivery = async (...args) => { await gate; return setDelivery(...args); };
  const building = f.build("run");
  await flush();
  let disposed = false;
  const disposing = f.dispose().then(() => { disposed = true; });
  await flush();
  assert.equal(disposed, false);
  release();
  const context = await building;
  await disposing;
  f.handover();
  assert.equal(await f.build("run"), context);
  assert.equal(await f.build("other"), undefined);
});
