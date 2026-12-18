import assert from "node:assert/strict";
import { test } from "node:test";
import { caller } from "./core-fixtures.js";
import { events, flush } from "./event-runtime.js";

async function correct(f: ReturnType<typeof events>, id: string) {
  const d = await f.get(id);
  const pending = await f.decisions.answer(id, d.revision, { kind: "text", text: `Correct ${id}` });
  f.clock.time++;
  return f.decisions.commit(id, pending.pending!.opId);
}

function identity(call: ReturnType<typeof events>["calls"][number]) {
  return { text: call.text, key: call.options.idempotencyKey };
}

test("restart replays originals before a later correction batched with an older launch notice", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("slow launch", "new");
  await service.fire();
  f.calls[0].accept();
  await f.answer("first");
  await f.answer("second");
  await service.fire();
  const original = f.calls[1];
  assert.match(original.text, /D-2 .*\n- D-3 /);
  original.accept();
  await flush();
  f.calls[0].settle();
  await flush();
  await correct(f, "D-2");
  await service.fire();
  const correction = f.calls[2];
  assert.match(correction.text, /D-1 .*started a new session.*\n- D-2 changed:/);
  correction.accept();
  await flush();
  await service.stop();

  const next = await f.restart();
  await next.fire();
  assert.deepEqual(f.calls.slice(3).map(identity), [original, correction].map(identity));
  const records = await f.decisions.dispatches.list(caller.sessionKey);
  assert.deepEqual(records.map((r) => r.admissionSequence), [2, 3], "notice reuses launch slot, not its sequence");
  assert.deepEqual(records.map((r) => r.idempotencyKey), [original, correction].map((call) => identity(call).key));
  await next.stop();
});

for (const count of [1, 2]) {
  test(`correcting all ${count} original member(s) retains both unsettled batches through restart`, async () => {
    const f = events();
    const service = await f.start();
    const ids = [];
    for (let i = 0; i < count; i++) ids.push((await f.answer(`original-${i}`)).id);
    await service.fire();
    f.calls[0].accept();
    await flush();
    for (const id of ids) await correct(f, id);
    await service.fire();
    assert.equal(f.calls.length, 2, "the correction need not wait for settlement");
    assert.match(f.calls[1].text, /changed: was/);
    f.calls[1].accept();
    await flush();
    await service.stop();
    const next = await f.restart();
    await next.fire();
    assert.deepEqual(f.calls.slice(2).map(identity), f.calls.slice(0, 2).map(identity));
    for (const id of ids) {
      const d = await f.get(id);
      assert.equal(d.delivery.answerRevision, 2);
      assert.equal(d.delivery.state, "uncertain");
    }
    await next.stop();
  });
}

test("an old failure remains retryable when its correction is already sent", async () => {
  const f = events();
  const service = await f.start();
  const { id } = await f.answer("original");
  await service.fire();
  f.calls[0].accept();
  await flush();
  await correct(f, id);
  await service.fire();
  f.calls[1].accept();
  f.calls[1].settle();
  await flush();
  const sent = await f.get(id);
  assert.equal(sent.delivery.state, "sent");
  f.calls[0].settle("failed");
  await flush();
  await service.stop();
  const next = await f.restart();
  await next.fire();
  assert.deepEqual(f.calls.slice(2).map(identity), [identity(f.calls[0])]);
  assert.deepEqual(await f.get(id), sent, "settling the old event cannot change the sent correction");
  await next.stop();
  const again = await f.restart();
  await again.fire();
  assert.equal(f.calls.length, 3, "both terminal journal slots are now reusable");
  await again.stop();
});

test("a late completion cannot release a slot reused by a newer batch", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("first");
  await service.fire();
  const [old] = await f.decisions.dispatches.list(caller.sessionKey);
  f.calls[0].accept();
  f.calls[0].settle();
  await flush();
  await f.answer("second");
  await service.fire();
  await f.decisions.dispatches.finish(old);
  const [current] = await f.decisions.dispatches.list(caller.sessionKey);
  assert.equal(current.journalSlot, old.journalSlot);
  assert.equal(current.admissionSequence, old.admissionSequence + 1);
  assert.equal(current.idempotencyKey, f.calls[1].options.idempotencyKey);
  assert.equal(current.pendingSource?.sessionId, caller.sessionId);
  await service.stop();
});

test("a reset retires journal-only work without sending to a replacement session", async () => {
  const f = events();
  const service = await f.start();
  const { id } = await f.answer("original");
  await service.fire();
  f.calls[0].accept();
  await flush();
  await correct(f, id);
  await service.fire();
  f.calls[1].accept();
  f.calls[1].settle();
  await flush();
  await service.stop();
  f.sessions.set(caller.sessionKey, "replacement");
  const next = await f.restart();
  await next.fire();
  assert.equal(f.calls.length, 2);
  assert.equal((await f.decisions.dispatches.pendingSessions()).size, 0);
  assert.equal((await f.get(id)).delivery.state, "sent");
  await next.stop();
});

test("interrupted journal release after a sent row requires cleanup, not another event", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("sent");
  await service.fire();
  f.decisions.dispatches.finish = async () => { throw new Error("interrupted release"); };
  f.calls[0].accept();
  f.calls[0].settle();
  await flush();
  assert.equal((await f.get("D-1")).delivery.state, "sent");
  await service.stop();
  const next = await f.restart();
  await next.fire();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.decisions.dispatches.pendingSessions()).size, 0);
  await next.stop();
});
