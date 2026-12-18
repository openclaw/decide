import assert from "node:assert/strict";
import test from "node:test";
import { postReceipt } from "../src/receipt.js";
import { caller } from "./core-fixtures.js";
import { events, flush } from "./event-runtime.js";

test("a source receipt is transcript-only and frozen across refusal, restart and concurrent correction", async () => {
  const f = events();
  await f.answer("first");
  await f.answer("second", "non-blocking");
  const service = await f.start();
  await service.fire();
  const [{ value: record }] = await f.store.dispatches.entries();
  f.calls[0].refuse();
  await flush();
  assert.equal(f.notices.length, 0);
  await service.stop();
  const next = await f.restart();
  await next.fire();
  assert.equal(f.calls[1].options.idempotencyKey, record.idempotencyKey);
  f.calls[1].accept();
  await flush();
  assert.equal(f.notices.length, 0);
  const row = await f.get("D-1");
  const change = await f.decisions.answer(row.id, row.revision, { kind: "text", text: "Blue" });
  await f.decisions.commit(row.id, change.pending!.opId);
  f.calls[1].settle();
  await flush();
  assert.deepEqual([...f.notices], [{
    generation: { sessionId: caller.sessionId },
    idempotencyKey: `${record.idempotencyKey}:receipt`,
    notice: {
      type: "decision-receipt", viewVersion: 1, text: "You answered D-1, D-2 in Decide.",
      data: { members: [{ id: "D-1", answerRevision: 1 }, { id: "D-2", answerRevision: 1 }] },
    },
  }]);
  // Even a repeated mirror attempt presents the exact same key to the host.
  await postReceipt(f.api, f.notices[0].generation, structuredClone(record));
  assert.deepEqual(f.notices[1], f.notices[0]);
  await next.fire();
  f.calls[2].accept();
  f.calls[2].settle();
  await flush();
  assert.notEqual(f.notices[2].idempotencyKey, f.notices[0].idempotencyKey);
  assert.deepEqual(f.notices[2].notice.data, { members: [{ id: "D-1", answerRevision: 2 }] });
  await next.stop();
  const restarted = await f.restart();
  await restarted.fire();
  assert.equal(f.notices.length, 3);
  await restarted.stop();
});

test("a launch posts no receipt in the destination; its source notification shares the answer receipt", async () => {
  const f = events();
  const service = await f.start();
  await f.answer("launch", "new");
  await service.fire();
  await f.answer("ordinary");
  f.calls[0].accept();
  f.calls[0].settle();
  await flush();
  assert.equal(f.notices.length, 0);
  await service.fire();
  f.calls[1].accept();
  f.calls[1].settle();
  await flush();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].generation.sessionId, caller.sessionId);
  assert.equal(f.notices[0].notice.text, "You answered D-1, D-2 in Decide.");
  assert.equal((await f.get("D-1")).delivery.sourceNotified, true);
  await service.stop();
});

for (const status of ["failed", "skipped", "throw", "pending"] as const) {
  test(`a ${status} receipt cannot change delivery, block the next dispatch or retry the event`, async () => {
    const f = events();
    f.api.runtime.system.postSessionNotice = async () => {
      if (status === "throw") throw new Error("revoked");
      if (status === "pending") return new Promise(() => {});
      if (status === "skipped") return { status, reason: "session-changed" };
      return { status, stage: "transcript", error: "unavailable" };
    };
    const service = await f.start();
    await f.answer("first");
    await service.fire();
    await f.answer("second");
    f.calls[0].accept();
    f.calls[0].settle();
    await flush();
    await service.fire();
    assert.equal((await f.get("D-1")).delivery.state, "sent");
    assert.equal(f.calls.length, 2);
    assert.match(f.calls[1].text, /D-2 /);
    if (status !== "pending") assert.match(f.warnings[0], /receipt .* dropped/);
    await service.fire(30_000);
    assert.equal(f.calls.length, 2);
    await service.stop();
  });
}

test("a replay confirming only prior input is not a delivered batch", async () => {
  const f = events();
  await f.answer("uncertain");
  const service = await f.start();
  await service.fire();
  f.calls[0].accept();
  f.calls[0].settle("failed");
  await flush();
  await service.fire(30_000);
  assert.equal((await f.get("D-1")).delivery.state, "uncertain");
  assert.equal(f.notices.length, 0);
  await service.stop();
});
