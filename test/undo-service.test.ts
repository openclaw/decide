import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createUndoService } from "../src/undo-service.js";
import { caller, fixture } from "./core-fixtures.js";

function setup() {
  const f = fixture();
  const timers = new Map<() => Promise<void>, number>();
  const service = createUndoService({
    decisions: f.decisions,
    now: f.now,
    schedule(callback, delay) {
      timers.set(callback, f.now() + delay);
      return () => timers.delete(callback);
    },
  });
  const ctx = { logger: { error: assert.fail } } as unknown as Parameters<
    OpenClawPluginService["start"]
  >[0];
  const pending = async (key: string) => {
    const { id } = await f.add(key);
    return f.decisions.answer(id, 1, { kind: "close" });
  };
  return {
    ...f,
    pending,
    timers,
    start: () => service.start(ctx),
    stop: () => service.stop!(ctx),
    async tick(time: number) {
      f.clock.time = time;
      for (const [callback, at] of timers) {
        if (at <= time) {
          timers.delete(callback);
          await callback();
        }
      }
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
