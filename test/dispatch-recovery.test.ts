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
