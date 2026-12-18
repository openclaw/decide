import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { caller } from "./core-fixtures.js";
import { events, flush } from "./event-runtime.js";

test("only scheduled work captures targets; mixed batches serialize admission, not settlement", async () => {
  const { start, answer, host, calls, get, target, store } = events();
  const service = await start();
  const scope = new AsyncLocalStorage<string>();
  const captures: unknown[] = [];
  host.capture = async () => { captures.push(scope.getStore()); };
  await answer("first", "non-blocking");
  assert.equal(calls.length, 0);
  await scope.run("closed client", () => answer("second"));
  assert.equal(calls.length, 0);
  await service.fire();
  assert.deepEqual(captures, [undefined]);
  const first = calls[0];
  assert.match(first.text, /D-1 .*\n- D-2 /);
  assert.equal(first.options.expectedTarget, target);
  assert.equal(first.options.presentation, "internal");
  assert.equal(first.options.createIfMissing, undefined);
  const [{ value: record }] = await store.dispatches.entries();
  assert.deepEqual(record.members, [{ id: "D-1", answerRevision: 1 }, { id: "D-2", answerRevision: 1 }]);
  assert.equal(record.text, first.text);
  assert.equal(record.idempotencyKey, first.options.idempotencyKey);
  assert.equal(record.sessionId, caller.sessionId);
  first.accept();
  await flush();
  assert.equal((await get("D-2")).delivery.awaitingSettlement, true);
  assert.equal((await get("D-2")).delivery.state, "uncertain");
  await answer("third");
  await service.fire();
  assert.equal(calls.length, 2);
  first.settle();
  await flush();
  assert.match(calls[1].text, /D-3 /);
  assert.doesNotMatch(calls[1].text, /D-1 /);
  assert.equal((await get("D-2")).delivery.state, "sent");
  await service.stop();
});

for (const accepted of [false, true]) {
  test(`restart reuses exact record ${accepted ? "after" : "before"} input commitment`, async () => {
    const { start, restart, answer, calls, get } = events();
    await answer("first");
    const service = await start();
    await service.fire();
    if (accepted) calls[0].accept();
    await flush();
    await service.stop();
    await answer("later");
    const next = await restart();
    await next.fire();
    assert.equal(calls[0].options.idempotencyKey, calls[1].options.idempotencyKey);
    assert.equal(calls[0].text, calls[1].text);
    if (!accepted) {
      calls[1].accept();
      calls[1].settle();
      await flush();
      await next.fire();
    }
    assert.match(calls[2].text, /D-2 /);
    assert.equal((await get("D-1")).delivery.state, accepted ? "uncertain" : "sent");
    await next.stop();
  });
}

for (const status of ["failed", "cancelled"] as const) {
  test(`${status} execution cannot be promoted to sent by an input-only replay`, async () => {
    const { start, answer, calls, get, restart } = events();
    await answer("first");
    const service = await start();
    await service.fire();
    calls[0].accept();
    calls[0].settle(status);
    await flush();
    assert.equal((await get("D-1")).delivery.state, "failed");
    await service.fire(30_000);
    assert.equal(calls[0].options.idempotencyKey, calls[1].options.idempotencyKey);
    assert.equal((await get("D-1")).delivery.state, "uncertain");
    assert.equal((await get("D-1")).delivery.awaitingSettlement, undefined);
    await service.stop();
    const next = await restart();
    await next.fire();
    assert.equal(calls.length, 2);
    await next.stop();
  });
}

for (const undo of [true, false]) {
  test(`change${undo ? " and undo" : ""} before admission invalidates the entire prepared batch`, async () => {
    const { start, answer, calls, get, decisions, host } = events();
    await answer("one", "non-blocking");
    await answer("two");
    let oldKey = "";
    host.capture = async () => {
      host.capture = async () => {};
      const row = await get("D-1");
      oldKey = `decide:${row.delivery.batchId}`;
      const change = await decisions.answer(row.id, row.revision, { kind: "text", text: "new answer" });
      if (undo) await decisions.undo(row.id, change.pending!.opId);
      else await decisions.commit(row.id, change.pending!.opId);
    };
    const service = await start();
    await service.fire();
    assert.equal(calls.length, 1);
    assert.notEqual(calls[0].options.idempotencyKey, oldKey);
    assert.match(calls[0].text, /D-2 /);
    assert.match(calls[0].text, undo ? /D-1 .*Proceed/ : /D-1 .*new answer/);
    assert.doesNotMatch(calls[0].text, /changed: was/);
    await service.stop();
  });
}

test("a post-admission edit cannot shrink replay or let a late receipt settle the correction", async () => {
  const { start, answer, calls, get, decisions, restart } = events();
  await answer("one", "non-blocking");
  await answer("two");
  const service = await start();
  await service.fire();
  const row = await get("D-1");
  const change = await decisions.answer(row.id, row.revision, { kind: "text", text: "replacement" });
  const changed = await decisions.commit(row.id, change.pending!.opId);
  assert.equal(changed.delivery.correction, true);
  calls[0].accept();
  await flush();
  await service.stop();
  const next = await restart();
  await next.fire();
  assert.equal(calls[1].text, calls[0].text);
  assert.equal(calls[1].options.idempotencyKey, calls[0].options.idempotencyKey);
  assert.match(calls[2].text, /changed: was "Proceed", now "replacement"/);
  assert.notEqual(calls[2].options.idempotencyKey, calls[0].options.idempotencyKey);
  assert.equal((await get("D-2")).delivery.state, "uncertain");
  await next.stop();
});

test("a reset between capture and enqueue retires the physical session without starting a turn", async () => {
  const { start, answer, add, sessions, calls, get, host } = events();
  await answer("one");
  await add("open");
  host.capture = async () => { sessions.set(caller.sessionKey, "replacement"); };
  const service = await start();
  await service.fire();
  assert.equal(calls.length, 0);
  assert.equal((await get("D-1")).delivery.state, "undeliverable");
  assert.equal((await get("D-2")).status, "withdrawn");
  await service.stop();
});

test("new session reserves a normal row and uses ordinary, keyed presentation on replay", async () => {
  const { start, answer, calls, sessions, get, restart } = events();
  await answer("one", "new");
  const service = await start();
  await service.fire();
  const key = "agent:main:decide-d-1";
  const { options, text } = calls[0];
  assert.equal(options.sessionKey, key);
  assert.equal(options.agentId, "main");
  assert.equal(options.createIfMissing, true);
  assert.equal(options.presentation, undefined);
  assert.equal(options.idempotencyKey, `decide:${sessions.get(key)}`);
  assert.match(text, /Question one\?[\s\S]*Person's answer: "Proceed/);
  await service.stop();
  const next = await restart();
  await next.fire();
  assert.equal(calls[1].options.idempotencyKey, options.idempotencyKey);
  calls[1].accept();
  calls[1].settle();
  await flush();
  const delivery = (await get("D-1")).delivery;
  assert.equal(delivery.channel, "new-session");
  assert.equal(delivery.newSessionKey, key);
  assert.equal(delivery.state, "sent");
  await next.stop();
});

test("a new-session collision cannot overwrite or send to someone else's session", async () => {
  const { start, answer, calls, sessions, get } = events();
  await answer("one", "new");
  sessions.set("agent:main:decide-d-1", "unrelated");
  const service = await start();
  await service.fire();
  assert.equal(calls.length, 0);
  assert.equal(sessions.get("agent:main:decide-d-1"), "unrelated");
  assert.equal((await get("D-1")).delivery.state, "undeliverable");
  await service.stop();
});

test("refused admission is not marked sent; stopping cancels the scheduled retry", async () => {
  const { start, answer, calls, get } = events();
  await answer("one");
  const service = await start();
  await service.fire();
  calls[0].refuse();
  await flush();
  assert.equal((await get("D-1")).delivery.error, "Not admitted");
  assert.equal((await get("D-1")).delivery.state, "failed");
  await service.stop();
  await service.fire(30_000);
  assert.equal(calls.length, 1);
});

test("only a matching physical session can cancel; stop joins the cancelled work", async () => {
  const { start, answer, calls, host } = events();
  host.cancelOnAbort = false;
  await answer("one");
  const service = await start();
  await service.fire();
  service.engine.cancelSession(caller.sessionKey, "different");
  assert.equal(calls[0].options.abortSignal?.aborted, false);
  service.engine.cancelSession(caller.sessionKey, caller.sessionId);
  assert.equal(calls[0].options.abortSignal?.aborted, true);
  let done = false;
  const stop = Promise.resolve(service.stop()).then(() => { done = true; });
  await flush();
  assert.equal(done, false);
  calls[0].settle("cancelled");
  await stop;
  assert.equal(done, true);
});

test("repeated corrections reference only the answer settled in conversation and its effects", async () => {
  const { decisions, add, calls, start } = events();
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
  const service = await start();
  await service.fire();
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /changed: was "Original answer", now "Final answer"\. You already did: "Applied original"/);
  assert.doesNotMatch(calls[0].text, /Unsent change|Unrelated effect/);
  assert.equal((await decisions.get(first.id))!.delivery.replacesRevision, 1);
  await service.stop();
});

test("the journal checks the entire batch atomically even when a member changes during the write", async () => {
  const f = events();
  await f.answer("A");
  await f.answer("B", "non-blocking");
  const admit = f.store.dispatches.compareAndApply;
  let invalidated = "";
  f.store.dispatches.compareAndApply = async (...args) => {
    f.store.dispatches.compareAndApply = admit;
    assert.equal(args[2].action, "set");
    invalidated = args[2].value.idempotencyKey;
    const row = await f.get("D-2");
    const pending = await f.decisions.answer(row.id, row.revision, { kind: "close" });
    await f.decisions.undo(row.id, pending.pending!.opId);
    return admit(...args);
  };
  const service = await f.start();
  await service.fire();
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.calls[0].options.idempotencyKey, invalidated);
  assert.match(f.calls[0].text, /D-1 .*\n- D-2 /);
  await service.stop();
});

for (const persisted of [false, true]) {
  test(`restart after interruption ${persisted ? "after" : "before"} the journal write never loses a member`, async () => {
    const f = events();
    await f.answer("A");
    await f.answer("B", "non-blocking");
    const admit = f.store.dispatches.compareAndApply;
    let prepared = "";
    f.store.dispatches.compareAndApply = async (...args) => {
      assert.equal(args[2].action, "set");
      prepared = args[2].value.idempotencyKey;
      if (persisted) await admit(...args);
      throw new Error("interrupted");
    };
    const service = await f.start();
    await service.fire();
    assert.equal(f.calls.length, 0);
    await service.stop();
    f.store.dispatches.compareAndApply = admit;
    const next = await f.restart();
    await next.fire();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].options.idempotencyKey === prepared, persisted);
    assert.match(f.calls[0].text, /D-1 .*\n- D-2 /);
    await next.stop();
  });
}

test("busy source admissions and a new session proceed while earlier turns are unsettled", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("running");
  await service.fire();
  f.calls[0].accept();
  await flush();
  await f.answer("queued");
  await service.fire();
  assert.match(f.calls[1].text, /Question queued/);
  await f.answer("launch", "new");
  await service.fire();
  assert.equal(f.calls[2].options.sessionKey, "agent:main:decide-d-3");
  assert.equal((await f.get("D-1")).delivery.awaitingSettlement, true);
  f.calls[2].accept();
  f.calls[2].settle();
  await flush();
  await service.fire();
  assert.equal(f.calls.length, 3, "the source notification still waits for ordered admission");
  f.calls[1].accept();
  await flush();
  await service.fire();
  assert.match(f.calls[3].text, /started a new session/);
  assert.equal(f.calls[3].options.sessionKey, caller.sessionKey);
  assert.equal((await f.get("D-2")).delivery.awaitingSettlement, true);
  f.calls[0].settle();
  f.calls[1].settle();
  f.calls[3].accept();
  f.calls[3].settle();
  await flush();
  assert.equal((await f.get("D-3")).delivery.sourceNotified, true);
  assert.equal(f.notices.length, 3);
  await service.stop();
});

test("several admitted batches and an unaccepted one retain distinct frozen keys and payloads across restart", async () => {
  const f = events();
  const service = await f.start();
  for (const i of [0, 1, 2]) {
    await f.answer(`answer-${i}`);
    await service.fire();
    if (i !== 2) f.calls[i].accept();
    await flush();
  }
  assert.equal((await f.store.dispatches.entries()).length, 3);
  await service.stop();
  const next = await f.restart();
  await next.fire();
  assert.equal(f.calls.length, 6);
  for (const i of [0, 1, 2]) {
    assert.equal(f.calls[i].options.idempotencyKey, f.calls[i + 3].options.idempotencyKey);
    assert.equal(f.calls[i].text, f.calls[i + 3].text);
  }
  f.calls[5].accept();
  f.calls[5].settle();
  await flush();
  assert.equal((await f.get("D-1")).delivery.state, "uncertain");
  assert.equal((await f.get("D-2")).delivery.state, "uncertain");
  assert.equal((await f.get("D-3")).delivery.state, "sent");
  await f.answer("another");
  await next.fire();
  assert.equal((await f.store.dispatches.entries()).length, 1, "only the new batch occupies a slot");
  await next.stop();
});

test("pending source edits do not hold launches behind the batching window", async () => {
  const f = events();
  const service = await f.start();
  const editing = await f.add("editing");
  await f.decisions.answer(editing.id, editing.revision, { kind: "close" });
  await f.answer("ordinary");
  await service.fire();
  assert.equal(f.calls.length, 0);
  await f.answer("launch", "new");
  await service.fire();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].options.createIfMissing, true);
  await service.stop();
});

test("refused source admission preserves order during backoff without delaying a launch", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("refused");
  await service.fire();
  f.calls[0].refuse();
  await flush();
  await f.answer("next");
  await f.answer("independent", "new");
  await service.fire();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].options.createIfMissing, true);
  await service.fire(30_000);
  assert.equal(f.calls[2].options.idempotencyKey, f.calls[0].options.idempotencyKey);
  f.calls[2].accept();
  await service.fire();
  assert.match(f.calls[3].text, /Question next/);
  await service.stop();
});

const archiveFailure = `SessionWorkStartError: Session "${caller.sessionKey}" is archived. Restore it before starting new work.`;
for (const stage of ["capture", "refused", "settlement"] as const) {
  test(`archived ${stage} is terminal for every member, including after restart`, async () => {
    const f = events();
    const service = await f.start();
    await f.answer("one");
    await f.answer("two");
    const cause = Object.assign(new Error("Restore this session first"), {
      name: "SessionWorkStartError", reason: "archived",
    });
    if (stage === "capture") f.host.capture = async () => { throw cause; };
    await service.fire();
    if (stage === "refused") f.calls[0].refuse("Work refused", cause);
    if (stage === "settlement") {
      f.calls[0].accept();
      f.calls[0].settle("failed", archiveFailure);
    }
    await flush();
    for (const id of ["D-1", "D-2"]) {
      const { delivery } = await f.get(id);
      assert.equal(delivery.state, "undeliverable");
      assert.match(delivery.error!, /archived.*Restore/);
      assert.equal(delivery.awaitingSettlement, undefined);
    }
    await service.fire(60_000);
    await service.stop();
    const next = await f.restart();
    await next.fire(60_000);
    assert.equal(f.calls.length, stage === "capture" ? 0 : 1);
    assert.equal(f.warnings.length, 0);
    assert.equal(f.notices.length, 0);
    await next.stop();
  });
}

test("archived source notification cannot undo or retry a successful launch", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("launch", "new");
  await service.fire();
  f.calls[0].accept();
  f.calls[0].settle();
  await service.fire();
  f.calls[1].refuse(archiveFailure);
  await service.fire(60_000);
  assert.equal(f.calls.length, 2);
  const { delivery } = await f.get("D-1");
  assert.equal(delivery.state, "sent");
  assert.equal(delivery.sourceNotice?.state, "undeliverable");
  assert.match(delivery.sourceNotice?.error ?? "", /archived/);
  await service.stop();
});

test("a transient refusal cannot delay a different source session", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("first");
  await service.fire();
  f.calls[0].refuse();
  await flush();
  const other = { ...caller, sessionKey: "agent:main:other", sessionId: "other" };
  f.sessions.set(other.sessionKey, other.sessionId);
  const d = await f.add("other", other);
  const pending = await f.decisions.answer(d.id, d.revision, { kind: "close" });
  await f.decisions.commit(d.id, pending.pending!.opId);
  await service.fire();
  assert.equal(f.calls[1].options.sessionKey, other.sessionKey);
  f.calls[1].accept();
  f.calls[1].settle();
  await flush();
  assert.equal((await f.get(d.id)).delivery.state, "sent");
  assert.equal((await f.get("D-1")).delivery.state, "failed");
  await service.stop();
});
