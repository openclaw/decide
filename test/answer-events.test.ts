import assert from "node:assert/strict";
import { test } from "node:test";
import { createUndoService } from "../src/undo-service.js";
import { caller } from "./core-fixtures.js";
import { events, flush } from "./event-runtime.js";
import { scheduled } from "./scheduler.js";

test("an idle non-blocking session gets one internal turn, not another for an agent resolution", async () => {
  const f = events();
  const service = await f.start();
  const row = await f.answer("idle", "non-blocking");
  assert.equal(f.calls.length, 0);
  await service.fire();
  const [event] = f.calls;
  assert.equal(event.options.sessionKey, caller.sessionKey);
  assert.equal(event.options.expectedTarget, f.target);
  assert.equal(event.options.presentation, "internal");
  assert.match(event.text, /Question idle\?.*Proceed/);
  assert.match(event.text, /Knowledge record: .*"id":"D-1","answerRevision":1,"committedAt":/);
  event.accept();
  event.settle();
  await flush();
  assert.equal((await f.get(row.id)).delivery.state, "sent");
  const other = await f.add("in chat");
  await f.decisions.agentResolve(other.id, caller, "We agreed here");
  await service.fire(30_000);
  assert.equal(f.calls.length, 1);
  await service.stop();
});

test("three overlapping undo windows produce one event in commit order, not decision ID order", async () => {
  const f = events();
  const undo = createUndoService({ decisions: f.decisions });
  const jobs = scheduled(f.now);
  await undo.start(jobs.ctx);
  const service = await f.start();
  const a = await f.add("a", caller, { blocking: false });
  const b = await f.add("b", caller, { blocking: false });
  const c = await f.add("c", caller, { blocking: false });
  await f.decisions.answer(c.id, 1, { kind: "text", text: "First" });
  f.clock.time += 500;
  await f.decisions.answer(a.id, 1, { kind: "close", text: "Already done" });
  f.clock.time += 500;
  await f.decisions.answer(b.id, 1, { kind: "close" });
  f.clock.time += 3000;
  for (const advance of [0, 500, 500]) {
    f.clock.time += advance;
    assert.equal(f.calls.length, 0);
    await jobs.tick();
    await service.fire();
  }
  const [event] = f.calls;
  assert.match(event.text, /D-3 .*"First"\n- D-1 .*closed without an answer: "Already done"\n- D-2 .*closed without an answer\n/);
  event.accept();
  event.settle();
  await flush();
  await service.fire(10_000);
  assert.equal(f.calls.length, 1);
  await service.stop();
  await undo.stop!(jobs.ctx);
});

test("undo releases a queued answer immediately; pending work in another session never delays it", async () => {
  const f = events();
  const service = await f.start();
  const pending = await f.decisions.answer((await f.add("pending")).id, 1, { kind: "close" });
  const other = await f.add("other", { ...caller, sessionKey: "agent:main:other", sessionId: "other" });
  await f.decisions.answer(other.id, 1, { kind: "close" });
  await f.answer("ready");
  await service.fire();
  assert.equal(f.calls.length, 0);
  await f.decisions.undo(pending.id, pending.pending!.opId);
  await service.fire();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].text, /D-3 /);
  await service.stop();
});

test("a stuck edit cannot move the ten-second deadline, even across restart", async () => {
  const f = events();
  const service = await f.start();
  const pending = await f.decisions.answer((await f.add("pending")).id, 1, { kind: "close" });
  await f.answer("first", "non-blocking");
  await service.fire();
  await service.fire(5_000);
  await f.answer("second", "non-blocking");
  await service.fire();
  await service.stop();
  const next = await f.restart();
  await next.fire(4_998);
  assert.equal(f.calls.length, 0);
  await next.fire(1);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].text, /D-2 .*\n- D-3 /);
  assert.doesNotMatch(f.calls[0].text, /D-1 /);
  assert.equal((await f.get(pending.id)).status, "pending");
  await next.stop();
});

test("a busy session gets an internal follow-up, with a later correction admitted after acceptance but before settlement", async () => {
  const f = events();
  const service = await f.start();
  const original = await f.answer("busy", "non-blocking");
  await service.fire();
  const [event] = f.calls;
  // The host pins enqueueSessionEvent to followup. Hold the receipt while the current turn is busy.
  assert.equal(event.options.presentation, "internal");
  assert.equal(event.options.expectedTarget, f.target);
  assert.equal(event.options.createIfMissing, undefined);
  const row = await f.get(original.id);
  const pending = await f.decisions.answer(row.id, row.revision, { kind: "text", text: "Hold off" });
  await f.decisions.commit(row.id, pending.pending!.opId);
  await service.fire();
  assert.equal(f.calls.length, 1);
  assert.equal(event.options.abortSignal?.aborted, false);
  event.accept();
  await flush();
  await service.fire();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].options.presentation, "internal");
  assert.match(f.calls[1].text, /changed: was "Proceed", now "Hold off"/);
  f.calls[1].accept();
  await flush();
  event.settle();
  await flush();
  assert.equal((await f.get(original.id)).delivery.awaitingSettlement, true);
  f.calls[1].settle();
  await flush();
  assert.equal((await f.get(original.id)).delivery.state, "sent");
  await service.stop();
});

for (const mixed of [false, true]) {
  test(`a started-session notice ${mixed ? "joins queued answers" : "wakes the source alone"} and replays independently`, async () => {
    const f = events();
    const service = await f.start();
    const launch = await f.answer("launch", "new");
    await service.fire();
    if (mixed) await f.answer("ordinary", "non-blocking");
    f.calls[0].accept();
    f.calls[0].settle();
    await flush();
    await service.fire();
    const notice = f.calls[1];
    assert.equal(notice.options.sessionKey, caller.sessionKey);
    assert.equal(notice.options.presentation, "internal");
    assert.notEqual(notice.options.idempotencyKey, f.calls[0].options.idempotencyKey);
    assert.match(notice.text, /D-1 .*started a new session: agent:main:decide-d-1.*work continues there, not here/);
    assert.equal(notice.text.includes("D-2 "), mixed);
    assert.equal(f.calls[0].text.match(/^Knowledge record: /gm)?.length, 1);
    assert.doesNotMatch(notice.text, /Knowledge record: .*"id":"D-1"/);
    assert.equal(notice.text.includes("Knowledge record:"), mixed);
    await service.stop();
    const next = await f.restart();
    await next.fire();
    assert.equal(f.calls[2].options.idempotencyKey, notice.options.idempotencyKey);
    assert.equal(f.calls[2].text, notice.text);
    f.calls[2].accept();
    f.calls[2].settle();
    await flush();
    const { delivery } = await f.get(launch.id);
    assert.equal(delivery.newSessionKey, f.calls[0].options.sessionKey);
    assert.equal(delivery.state, "sent");
    assert.equal(delivery.sourceNotified, true);
    assert.equal(f.calls.length, 3);
    await next.stop();
  });
}

test("a different decision entering Undo during target capture delays admission of the batch", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("first", "non-blocking");
  const other = await f.add("second");
  f.host.capture = async () => {
    f.host.capture = async () => {};
    await f.decisions.answer(other.id, 1, { kind: "close" });
  };
  await service.fire();
  assert.equal(f.calls.length, 0);
  const pending = await f.get(other.id);
  await f.decisions.commit(other.id, pending.pending!.opId);
  await service.fire();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].text, /D-1 .*\n- D-2 /);
  await service.stop();
});

test("only the reserved launch session can report its Knowledge save, not other effects or edits", async () => {
  const f = events();
  const service = await f.start();
  const { id } = await f.answer("launch", "new");
  await service.fire();
  const [launch] = f.calls;
  launch.accept();
  await flush();
  const { sessionKey } = launch.options;
  const destination = { ...caller, sessionKey, sessionId: f.sessions.get(sessionKey)! };
  const save = { text: "Stored", ref: "knowledge:claim-id@r1" };
  for (const patch of [{ sessionKey: "other" }, { sessionId: "reset" }, { agentId: "other" }]) {
    await assert.rejects(f.decisions.agentUpdate(id, { ...destination, ...patch }, { effects: [save] }), /different session/);
  }
  for (const patch of [
    { effects: [{ text: "Other effect" }] }, { effects: [save, { text: "Other effect" }] },
    { effects: [{ ...save, ref: "knowledge:claim-id@r2" }] },
    { effects: [save], context: "New" }, { effects: [save], withdraw: { reason: "Stop" } },
  ]) await assert.rejects(f.decisions.agentUpdate(id, destination, patch), /different session/);
  await f.decisions.agentUpdate(id, destination, { effects: [save] });
  launch.settle();
  await flush();
  await service.fire();
  const row = await f.get(id);
  assert.equal(row.effects.length, 1);
  assert.equal(row.effects[0].ref, save.ref);
  assert.equal(row.effects[0].text, "Saved to Knowledge");
  assert.equal(row.delivery.state, "sent");
  assert.doesNotMatch(f.calls[1].text, /Knowledge record:/);
  await service.stop();
});
