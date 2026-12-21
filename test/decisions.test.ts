import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createDecisions, createDecisionsWithStore } from "../src/decisions.js";
import {
  DecisionConflictError,
  DecisionNotFoundError,
  DecisionRuleError,
  DecisionStoreFullError,
  type DecisionChange,
} from "../src/decisions-api.js";
import { UNDO_WINDOW_MS } from "../src/types.js";
import { caller, fixture, input } from "./core-fixtures.js";

const option = { kind: "option", optionId: "there" } as const;
const text = { kind: "text", text: "elsewhere" } as const;
const close = { kind: "close" } as const;

test("runtime state opens on first use only, with durable namespace policies", async () => {
  const { store } = fixture();
  const opened: unknown[] = [];
  const api = {
    registrationMode: "cli-metadata",
    runtime: {
      state: {
        openKeyedStoreV2(options: { namespace: string }) {
          opened.push(options);
          return options.namespace === "decisions" ? store.decisions : store.catalog;
        },
      },
    },
  } as unknown as OpenClawPluginApi;
  const discovery = createDecisions(api);
  await assert.rejects(discovery.list(), /runtime registration/);
  const tools = createDecisions({ ...api, registrationMode: "tool-discovery" });
  const live = createDecisions({ ...api, registrationMode: "full" });
  assert.deepEqual(opened, []);
  await tools.create(input);
  assert.equal(opened.length, 2);
  opened.length = 0;
  assert.equal((await live.create(input)).deduped, true);
  await live.list();
  assert.deepEqual(opened, [
    { namespace: "decisions", maxEntries: 2000, overflowPolicy: "reject-new" },
    { namespace: "decision-index", maxEntries: 1, overflowPolicy: "reject-new" },
  ]);
});

test("invalid choices and conflicting recommendations never allocate an ID", async () => {
  const { decisions: api, add } = fixture();
  const [a, b] = input.options;
  for (const options of [
    [a],
    [b, b],
    [a, { ...b, recommended: true }],
    [{ ...a, irreversible: true }, b],
  ]) {
    await assert.rejects(api.create({ ...input, options }), DecisionRuleError);
  }
  const d = await add();
  assert.equal(d.id, "D-1");
  await assert.rejects(api.answer(d.id, 1, { ...option, optionId: "missing" }), DecisionRuleError);
  await assert.rejects(api.answer(d.id, 1, { ...text, text: "  " }), DecisionRuleError);
  await assert.rejects(api.answer("D-44", 1, option), DecisionNotFoundError);
  assert.deepEqual(await api.get(d.id), d);
});

test("concurrent creates dedupe, cap open blocking in each physical session, and reuse durable index", async () => {
  const { decisions: api, store, add } = fixture();
  const created = await Promise.all(["a", "a", "b", "c", "d"].map((key) => add(key)));
  assert.deepEqual(
    created.map((d) => d.id),
    ["D-1", "D-1", "D-2", "D-3", "D-4"],
  );
  assert.deepEqual(
    created.map((d) => d.blocking),
    [true, true, true, true, false],
  );
  assert.equal((await add("e", { ...caller, sessionId: "new" })).blocking, true);
  await api.agentResolve("D-1", caller, "Done");
  assert.equal((await add("f")).blocking, true);
  const restarted = createDecisionsWithStore(store);
  const retry = await restarted.create({ ...input, source: { ...caller, toolCallId: "a" } });
  assert.equal(retry.decision.status, "answered");
  assert.equal(retry.deduped, true);
  assert.equal((await restarted.create(input)).decision.id, "D-7");
});

test("call reservations include agent, key and physical session, but not run", async () => {
  const { decisions, store } = fixture();
  for (const patch of [{}, { agentId: "other" }, { sessionKey: "other" }, { sessionId: "other" }]) {
    const source = { ...input.source, ...patch };
    const first = await decisions.create({ ...input, source });
    assert.equal(first.deduped, false);
    const retry = await createDecisionsWithStore(store).create({
      ...input, source: { ...source, runId: "retry" },
    });
    assert.deepEqual(retry, { ...first, deduped: true });
  }
  assert.equal((await decisions.list()).length, 4);
});

test("a reservation pointing at another physical session is a conflict, not a retry", async () => {
  const { decisions, store, add } = fixture();
  const d = await add();
  const { comparison } = await store.decisions.observe(d.id);
  await store.decisions.compareAndApply(d.id, comparison, {
    operation: "update", action: "set",
    value: { ...d, source: { ...d.source, sessionId: "other" } },
  });
  await assert.rejects(decisions.create(input), DecisionConflictError);
});

test("interrupted creation resumes the same reservation; a full store still updates and dedupes", async () => {
  const { store, decisions: api, add } = fixture(1);
  const apply = store.decisions.compareAndApply;
  store.decisions.compareAndApply = async () => {
    throw new Error("interrupted");
  };
  await assert.rejects(add(), /interrupted/);
  store.decisions.compareAndApply = apply;
  const restarted = createDecisionsWithStore(store);
  assert.equal((await restarted.create(input)).decision.id, "D-1");
  await assert.rejects(add("new"), DecisionStoreFullError);
  assert.equal((await api.create(input)).deduped, true);
  assert.equal((await api.answer("D-1", 1, option)).revision, 2);
});

test("concurrent CAS, stale revision and wrong op reject without publishing changes", async () => {
  const { decisions: api, add } = fixture();
  const events: DecisionChange[] = [];
  const stop = api.onChange((change) => events.push(change));
  const d = await add();
  await add();
  const attempts = await Promise.allSettled([
    api.answer(d.id, 1, text),
    api.answer(d.id, 1, option),
  ]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.ok(
    attempts.some(
      (result) => result.status === "rejected" && result.reason instanceof DecisionConflictError,
    ),
  );
  await assert.rejects(api.answer(d.id, 1, text), DecisionConflictError);
  await assert.rejects(api.answer(d.id, 2, close), DecisionConflictError);
  await assert.rejects(api.undo(d.id, "wrong"), DecisionConflictError);
  await assert.rejects(api.commit(d.id, "wrong"), DecisionConflictError);
  const pending = (await api.get(d.id))!;
  assert.deepEqual(events, [{ decision: d }, { previous: d, decision: pending }]);
  stop();
  const restored = await api.undo(d.id, pending.pending!.opId);
  assert.deepEqual(restored, { ...d, revision: 3 });
  assert.equal(events.length, 2);
});

test("undo expires exactly at deadline, even before timer; overdue commit queues atomically on restart", async () => {
  const { decisions: api, store, add, now, clock } = fixture();
  const { id } = await add();
  const { pending } = await api.answer(id, 1, option);
  assert.equal(pending!.commitAt, now() + UNDO_WINDOW_MS);
  clock.time = pending!.commitAt - 1;
  assert.deepEqual(await api.commitOverdue(), []);
  clock.time++;
  await assert.rejects(api.undo(id, pending!.opId), DecisionConflictError);
  const restarted = createDecisionsWithStore(store, { now });
  const events: DecisionChange[] = [];
  restarted.onChange((change) => events.push(change));
  const [committed] = await restarted.commitOverdue();
  assert.equal(committed.status, "answered");
  assert.deepEqual(committed.answer, { ...option, at: 1000, committedAt: now(), revision: 1, by: "person" });
  assert.deepEqual(committed.delivery, { state: "queued", answerRevision: 1, correction: false });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].decision, committed);
  assert.deepEqual(await restarted.commitOverdue(), []);
  await assert.rejects(restarted.undo(id, pending!.opId), DecisionConflictError);
});

test("new-session choices can be undone until commit but cannot be changed afterwards", async () => {
  const { decisions, add, clock } = fixture();
  const { id } = await add("start", caller, {
    options: [input.options[0], { ...input.options[1], startsSession: true }],
  });
  const first = await decisions.answer(id, 1, option);
  clock.time += UNDO_WINDOW_MS - 1;
  const undone = await decisions.undo(id, first.pending!.opId);
  assert.equal(undone.status, "open");
  const next = await decisions.answer(id, undone.revision, option);
  const queued = await decisions.commit(id, next.pending!.opId);
  await assert.rejects(decisions.answer(id, queued.revision, close), DecisionRuleError);
  assert.deepEqual(await decisions.get(id), queued);
});

test("sent new-session delivery alone locks changes and keeps the destination", async () => {
  const { decisions, add } = fixture();
  const { id } = await add();
  const pending = await decisions.answer(id, 1, option);
  const done = await decisions.commit(id, pending.pending!.opId);
  const sent = await decisions.setDelivery(id, done.revision, {
    channel: "new-session", state: "sent", newSessionKey: "agent:main:started",
  });
  await assert.rejects(decisions.answer(id, sent.revision, text), {
    name: "DecisionRuleError", message: /own session\. Make changes there/,
  });
  assert.deepEqual(await decisions.get(id), sent);
});

for (const state of ["queued", "failed", "sent", "in-prompt", "uncertain"] as const) {
  test(`changing a ${state} answer restores exactly on undo and archives on commit`, async () => {
    const { decisions: api, add } = fixture();
    const { id } = await add();
    const p = await api.answer(id, 1, { kind: "close", text: " not now " });
    const closed = await api.commit(id, p.pending!.opId);
    assert.equal(closed.status, "closed");
    assert.equal(closed.answer!.text, "not now");
    const before = await api.setDelivery(id, 3, { state, answerRevision: 1, batchId: "frozen" });
    const changed = await api.answer(id, 4, text);
    const undone = await api.undo(id, changed.pending!.opId);
    assert.deepEqual(undone, { ...before, revision: 6 });
    const next = await api.answer(id, 6, text);
    const done = await api.commit(id, next.pending!.opId);
    const delivered = ["sent", "in-prompt", "uncertain"].includes(state);
    assert.deepEqual(done.delivery, {
      state: "queued",
      answerRevision: 2,
      correction: delivered,
      ...(delivered ? { replacesRevision: 1 } : {}),
    });
    assert.deepEqual(done.history, [closed.answer]);
    assert.equal(done.answer!.revision, 2);
    await assert.rejects(
      api.setDelivery(id, 8, { state: "sent", answerRevision: 1 }),
      DecisionConflictError,
    );
    await assert.rejects(
      api.setDelivery(id, 7, { state: "sent", answerRevision: 2 }),
      DecisionConflictError,
    );
    const again = await api.answer(id, 8, close);
    const final = await api.commit(id, again.pending!.opId);
    assert.deepEqual(final.history, [closed.answer, done.answer]);
    assert.deepEqual(final.answer, { ...close, revision: 3, at: 1000, committedAt: 1000, by: "person" });
    assert.equal(final.delivery.correction, delivered);
    assert.equal(final.delivery.replacesRevision, delivered ? 1 : undefined);
  });
}

test("agent actions require matching session key and ID; effects bind to committed revision", async () => {
  const { decisions: api, add } = fixture();
  const { id } = await add();
  for (const other of [
    { ...caller, sessionId: "other" },
    { ...caller, sessionKey: "other" },
  ]) {
    await assert.rejects(api.agentResolve(id, other, "Done"), DecisionRuleError);
    await assert.rejects(api.agentUpdate(id, other, { context: "new" }), DecisionRuleError);
  }
  const effects = [{ text: "Acted", ref: "commit" }];
  await assert.rejects(api.agentUpdate(id, caller, { effects }), DecisionRuleError);
  await assert.rejects(api.agentUpdate(id, caller, {}), DecisionRuleError);
  assert.equal((await api.agentUpdate(id, caller, { context: "new" })).context, "new");
  const resolved = await api.agentResolve(id, caller, "settled");
  assert.equal(resolved.answer!.by, "agent");
  assert.equal(resolved.delivery.state, "not-needed");
  await assert.rejects(api.agentResolve(id, caller, "again"), DecisionConflictError);
  await assert.rejects(api.agentUpdate(id, caller, { context: "new" }), DecisionRuleError);
  const p = await api.answer(id, 3, text);
  const updated = await api.agentUpdate(id, caller, { effects });
  assert.deepEqual(updated.effects, [{ ...effects[0], answerRevision: 1, at: 1000 }]);
  const changed = await api.commit(id, p.pending!.opId);
  assert.equal(changed.delivery.correction, true);
  assert.equal(changed.delivery.replacesRevision, 1);
  const final = await api.agentUpdate(id, caller, { effects });
  assert.deepEqual(
    final.effects.map((e) => e.answerRevision),
    [1, 2],
  );
  await assert.rejects(
    api.agentUpdate(id, caller, { withdraw: { reason: "gone" } }),
    DecisionConflictError,
  );
});

test("agent withdrawal cancels pending work and is terminal", async () => {
  const { decisions: api, add } = fixture();
  const { id } = await add();
  const p = await api.answer(id, 1, close);
  await assert.rejects(api.agentResolve(id, caller, "settled"), DecisionConflictError);
  const withdrawn = await api.agentUpdate(id, caller, { withdraw: { reason: "gone" } });
  assert.equal(withdrawn.withdrawnReason, "gone");
  assert.equal(withdrawn.pending, undefined);
  await assert.rejects(api.commit(id, p.pending!.opId), DecisionConflictError);
  await assert.rejects(api.answer(id, 3, text), DecisionConflictError);
});

test("retirement withdraws open and pending, fails unsent answers, and leaves other sessions alone", async () => {
  const { decisions: api, add } = fixture();
  await add("open");
  const pending = await add("pending");
  await api.answer(pending.id, 1, text);
  for (const state of ["queued", "failed", "sent", "in-prompt", "uncertain"] as const) {
    const { id } = await add(state);
    const p = await api.answer(id, 1, state === "failed" ? close : text);
    await api.commit(id, p.pending!.opId);
    await api.setDelivery(id, 3, { state, answerRevision: 1 });
  }
  await add("other", { ...caller, sessionId: "new" });
  await add("else", { ...caller, sessionKey: "else" });
  const retire = () => api.retireSession(caller.sessionKey, caller.sessionId, "reset");
  assert.equal((await retire()).length, 6);
  assert.equal((await api.list({ status: ["withdrawn"] })).length, 2);
  assert.equal((await api.list({ status: ["open"] })).length, 2);
  assert.deepEqual(
    (await api.list())
      .filter((d) => d.delivery.state === "undeliverable")
      .map((d) => d.source.toolCallId),
    ["queued", "failed", "in-prompt", "uncertain"],
  );
  assert.deepEqual(await retire(), []);
});

test("optional host properties persist as JSON and all subscribers see a successful write", async () => {
  const { store } = fixture();
  const errors: unknown[] = [];
  const api = createDecisionsWithStore(store, { onError: (error) => errors.push(error) });
  const changes: DecisionChange[] = [];
  api.onChange(() => {
    throw new Error("listener");
  });
  api.onChange((change) => changes.push(change));
  const { decision } = await api.create({
    ...input,
    source: { ...input.source, runId: undefined },
  });
  assert.equal("runId" in decision.source, false);
  assert.deepEqual(changes, [{ decision: await api.get(decision.id) }]);
  assert.equal(errors.length, 1);
});

test("Send now orders answers by actual commit, not click time", async () => {
  const { commitOrder } = await import("../src/delivery-batch.js");
  const { add, decisions, clock } = fixture();
  const a = await add("a");
  const b = await add("b");
  const first = await decisions.answer(a.id, 1, text);
  clock.time++;
  const second = await decisions.answer(b.id, 1, text);
  const sent = await decisions.commit(b.id, second.pending!.opId);
  clock.time += UNDO_WINDOW_MS;
  const later = await decisions.commit(a.id, first.pending!.opId);
  assert.deepEqual([later, sent].sort(commitOrder).map((d) => d.id), [b.id, a.id]);
});

test("a pending change to an already sent answer is withdrawn on reset", async () => {
  const { decisions, add } = fixture();
  const { id } = await add();
  const first = await decisions.answer(id, 1, text);
  const committed = await decisions.commit(id, first.pending!.opId);
  const sent = await decisions.setDelivery(id, committed.revision, { state: "sent", channel: "event" });
  await decisions.answer(id, sent.revision, close);
  await decisions.retireSession(caller.sessionKey, caller.sessionId, "reset");
  assert.equal((await decisions.get(id))!.status, "withdrawn");
});

test("late Knowledge reports follow their answer revision without moving other effects", async () => {
  const { decisions, add } = fixture();
  const { id } = await add();
  const first = await decisions.answer(id, 1, option);
  const done = await decisions.commit(id, first.pending!.opId);
  const second = await decisions.answer(id, done.revision, text);
  await decisions.commit(id, second.pending!.opId);
  const result = await decisions.agentUpdate(id, caller, { effects: [
    { text: "Saved to Knowledge", ref: "knowledge:claim-id-1@r1" }, { text: "Applied" },
  ] });
  assert.deepEqual(result.effects.map((e) => e.answerRevision), [1, 2]);
  await assert.rejects(decisions.agentUpdate(id, caller, {
    effects: [{ text: "Future", ref: "knowledge:claim-id-3@r3" }],
  }), /Unknown answer revision/);
});
