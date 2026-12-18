import assert from "node:assert/strict";
import test from "node:test";
import { inbox } from "../src/view-model/inbox.js";
import {
  pageTarget,
  readLocation,
  resolveLocation,
  sameLocation,
} from "../src/view-model/location.js";
import { item } from "./delivery-fixture.js";

const open = item(1, { status: "open", answer: undefined });
const done = item(2);
const data = inbox([open, done]);

test("host page params round-trip without a p. prefix and preserve explicit visibility", () => {
  for (const conversation of [false, true, undefined]) {
    const state = { view: "done", decision: done.id, conversation } as const;
    const target = pageTarget(state);
    assert.equal(target.id, "decide");
    assert.deepEqual(target.params, {
      view: "done",
      decision: "D-2",
      ...(conversation === undefined ? {} : { conversation: conversation ? "1" : "0" }),
    });
    assert.ok(sameLocation(state, readLocation(target.params)));
  }
  assert.deepEqual(pageTarget({ view: "open" }).params, { view: "open" });
  assert.ok(!sameLocation({ view: "open" }, { view: "open", conversation: false }));
});

test("links follow the decision across tabs, with or without the original tab", () => {
  for (const [row, tab] of [
    [open, "open"],
    [done, "done"],
  ] as const) {
    for (const view of ["open", "done", "unknown"]) {
      const state = readLocation({ view, decision: row.id });
      assert.deepEqual(resolveLocation(data, state), { tab, row });
    }
    assert.deepEqual(resolveLocation(data, readLocation({ decision: row.id })), { tab, row });
  }
});

test("invalid params default safely; stale ids preserve the requested tab even with no rows", () => {
  assert.deepEqual(readLocation({ view: "other", decision: "D-X", conversation: "yes" }), {
    view: "open",
    decision: undefined,
    conversation: undefined,
  });
  const stale = readLocation({ view: "done", decision: "D-999" });
  for (const rows of [data, inbox([])]) {
    assert.deepEqual(resolveLocation(rows, stale), { tab: "done", row: undefined });
  }
});
