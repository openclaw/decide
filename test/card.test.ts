import assert from "node:assert/strict";
import test from "node:test";
import { cardState } from "../src/view-model/card.js";
import { changeNotice, knowledgeStatus } from "../src/view-model/inbox.js";
import { caller, fixture } from "./core-fixtures.js";

test("the card follows open, pending, undo, sent, changed and closed states", async () => {
  const { add, decisions } = fixture();
  const d = await add();
  assert.deepEqual(cardState(d), { kind: "open" });
  const pending = await decisions.answer(d.id, d.revision, { kind: "text", text: "Later" });
  assert.deepEqual(cardState(pending), { kind: "pending" });
  const undone = await decisions.undo(d.id, pending.pending!.opId);
  assert.deepEqual(cardState(undone), { kind: "open" });
  const next = await decisions.answer(d.id, undone.revision, { kind: "option", optionId: "here" });
  const queued = await decisions.commit(d.id, next.pending!.opId);
  assert.deepEqual(cardState(queued), { kind: "receipt", line: "You chose Here · Waiting to be sent." });
  const sent = await decisions.setDelivery(d.id, queued.revision, { state: "sent", channel: "event" });
  assert.deepEqual(cardState(sent), { kind: "receipt", line: "You chose Here · Sent" });
  const change = await decisions.answer(d.id, sent.revision, { kind: "close" });
  assert.deepEqual(cardState(change), { kind: "pending" });
  const closed = await decisions.commit(d.id, change.pending!.opId);
  assert.equal(closed.delivery.correction, true);
  assert.deepEqual(cardState(closed), { kind: "receipt", line: "Closed without answering · Waiting to be sent." });
});

test("the card distinguishes conversation resolutions and withdrawals from sent answers", async () => {
  const { add, decisions } = fixture();
  const settled = await decisions.agentResolve((await add()).id, caller, "Blue");
  const withdrawn = await decisions.agentUpdate((await add("second")).id, caller, { withdraw: { reason: "Obsolete" } });
  assert.deepEqual(cardState(settled), { kind: "receipt", line: "Settled in chat · Blue" });
  assert.deepEqual(cardState(withdrawn), { kind: "receipt", line: "Withdrawn · Obsolete" });
});

test("only a valid Knowledge ref for the current answer marks it saved, not acted on", async () => {
  const { add, decisions } = fixture();
  const { id } = await add();
  const pending = await decisions.answer(id, 1, { kind: "option", optionId: "here" });
  const queued = await decisions.commit(id, pending.pending!.opId);
  const sent = await decisions.setDelivery(id, queued.revision, { state: "sent", channel: "event" });
  for (const ref of [undefined, "knowledge:", "knowledge:claim-id", "knowledge:claim-id@r2", "other:claim-id@r1"]) {
    assert.equal(knowledgeStatus({ ...sent, effects: [{ text: "Saved to Knowledge", ref, answerRevision: 1, at: 1 }] }), "");
  }
  const saved = await decisions.agentUpdate(id, caller, {
    effects: [{ text: "Stored", ref: "knowledge:claim-id@r1" }],
  });
  assert.equal(knowledgeStatus(saved), " · Saved to Knowledge");
  assert.deepEqual(cardState(saved), { kind: "receipt", line: "You chose Here · Sent · Saved to Knowledge" });
  assert.equal(changeNotice(saved), changeNotice(sent));
  const change = await decisions.answer(id, saved.revision, { kind: "close" });
  const closed = await decisions.commit(id, change.pending!.opId);
  assert.equal(knowledgeStatus(closed), "");
  const corrected = await decisions.agentUpdate(id, caller, {
    effects: [{ text: "Replaced", ref: "knowledge:replacement-id@r2" }],
  });
  assert.equal(knowledgeStatus(corrected), " · Saved to Knowledge");
});
