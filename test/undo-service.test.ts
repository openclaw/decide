import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduled } from "./scheduler.js";
import { createUndoService } from "../src/undo-service.js";
import { caller, fixture } from "./core-fixtures.js";

function setup() {
  const f = fixture();
  const { ctx, timers, errors, tick } = scheduled(f.now);
  const service = createUndoService({ decisions: f.decisions });
  const pending = async (key: string) => {
    const { id } = await f.add(key);
    return f.decisions.answer(id, 1, { kind: "close" });
  };
  return {
    ...f,
    pending,
    timers, errors,
    start: () => service.start(ctx),
    stop: () => service.stop!(ctx),
    async tick(time: number) {
      f.clock.time = time;
      await tick();
    },
  };
}

test("startup commits overdue answers, schedules remaining absolute deadlines, and stops cleanly", async () => {
  const { start, stop, timers, decisions, pending, clock, tick } = setup();
  const a = await pending("overdue");
  clock.time = 4000;
  const b = await pending("later");
  clock.time = 6000;
  await start();
  await tick(6000);
  assert.equal((await decisions.get(a.id))!.status, "closed");
  assert.deepEqual([...timers.values()], [8000]);
  await start();
  assert.deepEqual([...timers.values()], [8000]);
  await tick(7999);
  assert.equal((await decisions.get(b.id))!.status, "pending");
  await tick(8000);
  assert.equal((await decisions.get(b.id))!.status, "closed");
  const c = await pending("fresh");
  assert.deepEqual([...timers.values()], [12000]);
  const [stale] = timers.keys();
  await stop();
  assert.equal(timers.size, 0);
  await stale();
  await pending("after-stop");
  assert.equal(timers.size, 0);
  assert.equal((await decisions.get(c.id))!.status, "pending");
});

test("undo, replacement op, withdrawal and commitNow disarm stale timers", async () => {
  const { start, stop, timers, decisions, pending } = setup();
  await start();
  const a = await pending("undo");
  const [stale] = timers.keys();
  await decisions.undo(a.id, a.pending!.opId);
  const b = await decisions.answer(a.id, 3, { kind: "text", text: "replacement" });
  assert.equal(timers.size, 1);
  await stale();
  assert.deepEqual(await decisions.get(a.id), b);
  await decisions.agentUpdate(a.id, caller, { withdraw: { reason: "obsolete" } });
  assert.equal(timers.size, 0);
  const c = await pending("now");
  await decisions.commit(c.id, c.pending!.opId);
  assert.equal(timers.size, 0);
  await stop();
});

test("live events during startup beat stale snapshots and stopping prevents late subscriptions", async () => {
  const { start, stop, timers, decisions, pending } = setup();
  const a = await pending("snapshot");
  const list = decisions.list;
  decisions.list = async (filter) => {
    const rows = await list(filter);
    await decisions.undo(a.id, a.pending!.opId);
    await pending("new");
    return rows;
  };
  await start();
  assert.equal(timers.size, 1);
  await stop();
  decisions.list = async (filter) => {
    await stop();
    return list(filter);
  };
  await start();
  assert.equal(timers.size, 0);
});

test("an overdue commit retries after a transient write failure without a restart", async () => {
  const { start, stop, timers, decisions, pending, tick, store, errors } = setup();
  const row = await pending("retry");
  await start();
  const apply = store.decisions.compareAndApply;
  store.decisions.compareAndApply = async () => { throw new Error("unavailable"); };
  await tick(5000);
  assert.match(errors[0], /unavailable/);
  assert.deepEqual([...timers.values()], [35000]);
  store.decisions.compareAndApply = apply;
  await tick(35000);
  assert.equal((await decisions.get(row.id))!.status, "closed");
  assert.equal(timers.size, 0);
  await stop();
});

test("service stop joins an already-running undo commit", async () => {
  const { start, stop, pending, tick, decisions } = setup();
  const row = await pending("joined");
  await start();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const commit = decisions.commit;
  decisions.commit = async (...args) => { await gate; return commit(...args); };
  const due = tick(5000);
  let stopped = false;
  const stopping = Promise.resolve(stop()).then(() => { stopped = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  release();
  await Promise.all([due, stopping]);
  assert.equal((await decisions.get(row.id))!.status, "closed");
});
