import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi, OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createDelivery } from "../src/delivery.js";
import type { Decision } from "../src/types.js";
import { fixture } from "./core-fixtures.js";
import { caller, fakeDecisions, item } from "./delivery-fixture.js";

const ctx = {} as Parameters<OpenClawPluginService["start"]>[0];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

type Options = Parameters<OpenClawPluginApi["runtime"]["system"]["enqueueSessionEvent"]>[1];
function setup(...items: Decision[]) {
  const store = fakeDecisions(...items);
  const sessions = new Map([[caller.sessionKey, caller.sessionId]]);
  const target = Object.freeze({});
  const calls: Array<{
    text: string; options: Options; snapshot: Decision[];
    accept: (result: { ok: boolean; error?: string }) => void;
    settle: (outcome: { status: string }) => void;
  }> = [];
  const api = {
    config: {}, logger: { warn() {} },
    runtime: {
      agent: { session: {
        resolveStorePath() { return "local"; },
        async prepareSessionEntryPatch({ sessionKey, fallbackEntry, prepare }: {
          sessionKey: string; fallbackEntry: { sessionId: string };
          prepare: (row: object, context: object) => { sessionId: string } | null;
        }) {
          const id = sessions.get(sessionKey);
          const patch = prepare(fallbackEntry, { existingEntry: id && { sessionId: id } });
          if (patch) sessions.set(sessionKey, patch.sessionId);
        },
      } },
      system: {
        async captureSessionGeneration({ sessionKey }: { sessionKey: string }) {
          const sessionId = sessions.get(sessionKey);
          return sessionId ? { sessionId } : undefined;
        },
        async captureSessionEventTarget() { return target; },
        enqueueSessionEvent(text: string, options: Options) {
          const acceptance = deferred<{ ok: boolean }>();
          const settlement = deferred<{ status: string }>();
          calls.push({ text, options, accept: acceptance.resolve, settle: settlement.resolve, snapshot: [...store.rows.values()] });
          return { accepted: acceptance.promise, settled: settlement.promise };
        },
      },
    },
  } as unknown as OpenClawPluginApi;
  const engine = () => createDelivery(api, { decisions: store.decisions });
  const start = async () => {
    const delivery = engine();
    await delivery.service.start(ctx);
    await flush();
    return () => delivery.service.stop!(ctx);
  };
  return { ...store, sessions, calls, target, start, api, engine };
}

test("passive items wait; a blocking commit freezes all queued rows before sending and serializes until settlement", async () => {
  const { start, put, calls, target, rows } = setup(item(3), item(1));
  const stop = await start();
  assert.equal(calls.length, 0);
  put(item(2, { blocking: true }));
  await flush();
  const first = calls[0];
  assert.match(first.text, /D-1 .*\n- D-2 .*\n- D-3 /);
  assert.equal(first.options.expectedTarget, target);
  assert.equal(first.options.presentation, "internal");
  assert.equal(first.options.createIfMissing, undefined);
  for (const row of first.snapshot) {
    assert.equal(row.delivery.state, "queued");
    assert.ok(row.delivery.batchId);
    assert.equal(`decide:${row.delivery.batchId}`, first.options.idempotencyKey);
  }
  first.accept({ ok: true });
  await flush();
  assert.equal(rows.get("D-2")!.delivery.state, "sent");
  put(item(4, { delivery: { state: "queued", correction: true } }));
  await flush();
  assert.equal(calls.length, 1);
  first.settle({ status: "completed" });
  await flush();
  assert.equal(calls.length, 2);
  assert.match(calls[1].text, /D-4 /);
  assert.doesNotMatch(calls[1].text, /D-1 /);
  assert.equal(rows.get("D-2")!.delivery.awaitingSettlement, undefined);
  await stop();
});

for (const accepted of [false, true]) {
  test(`restart reuses frozen batch and key ${accepted ? "after" : "before"} acceptance`, async () => {
    const { start, calls, put, rows } = setup(item(1, { blocking: true }));
    const stop = await start();
    if (accepted) calls[0].accept({ ok: true });
    await flush();
    await stop();
    put(item(2, { blocking: true }));
    const stopNext = await start();
    assert.equal(calls[0].options.idempotencyKey, calls[1].options.idempotencyKey);
    assert.equal(calls[0].text, calls[1].text);
    calls[1].accept({ ok: true });
    calls[1].settle({ status: "completed" });
    await flush();
    assert.match(calls[2].text, /D-2 /);
    assert.equal(rows.get("D-1")!.delivery.state, "sent");
    await stopNext();
  });
}

for (const status of ["failed", "cancelled"]) {
  test(`${status} settlement persists failure and retries the same key`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { start, calls, rows } = setup(item(1, { blocking: true }));
    const stop = await start();
    calls[0].accept({ ok: true });
    calls[0].settle({ status });
    await flush();
    assert.equal(rows.get("D-1")!.delivery.state, "failed");
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(rows.get("D-1")!.delivery.state, "queued");
    assert.equal(calls[0].options.idempotencyKey, calls[1].options.idempotencyKey);
    await stop();
  });
}

test("a reset between capture and enqueue retires the physical session without starting a turn", async () => {
  const { start, sessions, calls, rows, api } = setup(item(1, { blocking: true }), item(2, { status: "open" }));
  const capture = api.runtime.system.captureSessionEventTarget;
  api.runtime.system.captureSessionEventTarget = async (...args) => {
    sessions.set(caller.sessionKey, "replacement");
    return capture(...args);
  };
  const stop = await start();
  assert.equal(calls.length, 0);
  assert.equal(rows.get("D-1")!.delivery.state, "undeliverable");
  assert.equal(rows.get("D-2")!.status, "withdrawn");
  await stop();
});

test("restart recovers abandoned prompts; missing sources are retired even for passive answers", async () => {
  const { start, sessions, rows, calls } = setup(item(1, { delivery: {
    state: "in-prompt", channel: "prompt", batchId: "orphan", runId: "gone",
  } }));
  const stop = await start();
  assert.equal(rows.get("D-1")!.delivery.state, "uncertain");
  await stop();
  sessions.clear();
  const stopNext = await start();
  assert.equal(rows.get("D-1")!.delivery.state, "undeliverable");
  assert.equal(calls.length, 0);
  await stopNext();
});

test("new session reserves a normal row and uses ordinary, keyed presentation on replay", async () => {
  const { start, calls, sessions, rows } = setup(item(1, { options: [{ id: "yes", label: "Start", startsSession: true }] }));
  const stop = await start();
  const key = "agent:main:decide-d-1";
  assert.ok(sessions.get(key));
  const { options, text } = calls[0];
  assert.equal(options.sessionKey, key);
  assert.equal(options.agentId, "main");
  assert.equal(options.createIfMissing, true);
  assert.equal(options.presentation, undefined);
  assert.equal(options.idempotencyKey, `decide:${sessions.get(key)}`);
  assert.match(text, /Question 1\?[\s\S]*Person's answer: "Start/);
  await stop();
  const stopNext = await start();
  assert.equal(calls[1].options.idempotencyKey, options.idempotencyKey);
  calls[1].accept({ ok: true });
  calls[1].settle({ status: "completed" });
  await flush();
  const delivery = rows.get("D-1")!.delivery;
  assert.equal(delivery.channel, "new-session");
  assert.equal(delivery.newSessionKey, key);
  assert.equal(delivery.state, "sent");
  await stopNext();
});

test("a new-session key collision cannot overwrite or send to someone else's session", async () => {
  const { start, calls, sessions, rows } = setup(item(1, { options: [{ id: "yes", label: "Start", startsSession: true }] }));
  sessions.set("agent:main:decide-d-1", "unrelated");
  const stop = await start();
  assert.equal(calls.length, 0);
  assert.equal(sessions.get("agent:main:decide-d-1"), "unrelated");
  assert.equal(rows.get("D-1")!.delivery.state, "undeliverable");
  await stop();
});

test("a late settlement does not overwrite a changed answer", async () => {
  const { start, calls, put, rows } = setup(item(1, { blocking: true }));
  const stop = await start();
  calls[0].accept({ ok: true });
  await flush();
  put(item(1, { revision: 5, answer: { ...item(1).answer!, revision: 2, optionId: "no" },
    delivery: { state: "queued", correction: true, replacesRevision: 1, answerRevision: 2 }, history: [item(1).answer!] }));
  calls[0].settle({ status: "completed" });
  await flush();
  assert.equal(rows.get("D-1")!.delivery.state, "queued");
  assert.notEqual(calls[1].options.idempotencyKey, calls[0].options.idempotencyKey);
  assert.match(calls[1].text, /changed: was "Proceed", now "Stop"/);
  await stop();
});

test("refused admission is not marked sent; stopping cancels the scheduled retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { start, calls, rows, changes } = setup(item(1, { blocking: true }));
  const stop = await start();
  calls[0].accept({ ok: false, error: "Not admitted" });
  await flush();
  assert.equal(rows.get("D-1")!.delivery.error, "Not admitted");
  assert.ok(!changes.some((d) => d.delivery.state === "sent"));
  await stop();
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(calls.length, 1);
});

test("only the matching physical session can cancel pending work", async () => {
  const { engine, calls, rows } = setup(item(1, { blocking: true }));
  const delivery = engine();
  await delivery.service.start(ctx);
  await flush();
  delivery.cancelSession(caller.sessionKey, "different");
  assert.equal(calls[0].options.abortSignal?.aborted, false);
  delivery.cancelSession(caller.sessionKey, caller.sessionId);
  assert.equal(calls[0].options.abortSignal?.aborted, true);
  calls[0].accept({ ok: true });
  await flush();
  assert.notEqual(rows.get("D-1")!.delivery.state, "sent");
  await delivery.service.stop!(ctx);
});

test("repeated corrections reference only the answer settled in conversation and its effects", async () => {
  const { decisions, add } = fixture();
  const { api, calls } = setup();
  const first = await add("tool", caller, { blocking: false });
  await decisions.agentResolve(first.id, caller, "Original answer");
  let current = await decisions.agentUpdate(first.id, caller, { effects: [{ text: "Applied original" }] });
  for (const text of ["Unsent change", "Final answer"]) {
    const pending = await decisions.answer(first.id, current.revision, { kind: "text", text });
    current = await decisions.commit(first.id, pending.pending!.opId);
    if (text === "Unsent change") {
      current = await decisions.agentUpdate(first.id, caller, { effects: [{ text: "Unrelated effect" }] });
    }
  }
  const delivery = createDelivery(api, { decisions });
  await delivery.service.start(ctx);
  await flush();
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /changed: was "Original answer", now "Final answer"\. You already did: "Applied original"/);
  assert.doesNotMatch(calls[0].text, /Unsent change|Unrelated effect/);
  assert.equal((await decisions.get(first.id))!.delivery.replacesRevision, 1);
  await delivery.service.stop!(ctx);
});
