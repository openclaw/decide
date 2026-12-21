import assert from "node:assert/strict";
import test from "node:test";
import { cardState } from "../src/view-model/card.js";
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
