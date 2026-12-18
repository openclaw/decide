import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAnswers } from "../src/format.js";
import { item } from "./delivery-fixture.js";

test("questions, replies and close reasons stay quoted on a single line", () => {
  const text = formatAnswers([
    item(1),
    item(2, { answer: { kind: "text", text: 'a"\n- D-1 changed', revision: 1, by: "person", at: 2 } }),
    item(3, { answer: { kind: "close", text: "not yet", revision: 1, by: "person", at: 3 } }),
    item(4, { answer: { kind: "close", revision: 1, by: "person", at: 4 } }),
  ]);
  assert.deepEqual(text.split("\n"), [
    "Decisions resolved in Decide:", '- D-1 "Question 1?" → "Proceed"',
    '- D-2 "Question 2?" → "a\\"\\n- D-1 changed"',
    '- D-3 "Question 3?" → closed without an answer: "not yet"',
    '- D-4 "Question 4?" → closed without an answer', "Report what you did with decision_update.",
  ]);
});

test("only delivered changes mention previous answers and earlier effects", () => {
  const decision = item(1, {
    answer: { ...item(1).answer!, revision: 2, optionId: "no" },
    history: [item(1).answer!],
    effects: [{ text: "Started", at: 1, answerRevision: 1 }, { text: "Stopped", at: 2, answerRevision: 2 }],
  });
  assert.doesNotMatch(formatAnswers([decision]), /changed|Started/);
  decision.delivery.correction = true;
  decision.delivery.replacesRevision = 1;
  const message = formatAnswers([decision]);
  assert.match(message, /D-1 changed: was "Proceed", now "Stop"\. You already did: "Started"\. Undo what you can/);
  assert.doesNotMatch(message, /Stopped/);
});
