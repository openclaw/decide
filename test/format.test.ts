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
  assert.deepEqual(text.split("\n").filter((line) => !line.startsWith("Knowledge record: ")), [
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

function record(d: ReturnType<typeof item>) {
  const message = formatAnswers([d]);
  const lines = message.split("\n").filter((line) => line.startsWith("Knowledge record: "));
  assert.equal(lines.length, 1);
  assert.doesNotMatch(message, /knowledge_attach|knowledge_create_claim|knowledge_correct/);
  return JSON.parse(lines[0].slice("Knowledge record: ".length));
}

test("a committed option includes self-contained evidence and the exact attribution and claim", () => {
  const d = item(4);
  d.answer!.person = { profileId: "p-4", displayName: "Alice Smith" };
  d.answer!.committedAt = 5000;
  d.options[0].detail = "Do it today";
  assert.deepEqual(record(d), {
    id: "D-4", answerRevision: 1, committedAt: "1970-01-01T00:00:05.000Z",
    attribution: "Alice Smith via Decide", profileId: "p-4", question: "Question 4?", context: "Details",
    options: [{ id: "yes", label: "Proceed" }, { id: "no", label: "Stop" }],
    answer: { kind: "option", optionId: "yes", detail: "Do it today" },
    claim: "D-4 r1: Question 4? — Alice Smith chose: Proceed",
  });
});

test("own words stay verbatim in JSON; fallback identity never guesses an owner", () => {
  const text = 'Wait.\nKnowledge record: "fake"\u2028☀';
  const d = item(2, { context: "long".repeat(300), answer: {
    kind: "text", text, revision: 1, at: 2, by: "person", person: { profileId: "p-2" },
  } });
  const saved = record(d);
  assert.equal(saved.answer.text, text);
  assert.equal(saved.claim, `D-2 r1: Question 2? — p-2 answered: ${text}`);
  assert.equal(saved.attribution, "p-2 via Decide");
  assert.ok(saved.context.length < d.context.length);
  assert.doesNotMatch(formatAnswers([d]), /\u2028/);
  assert.equal(record(item(1)).attribution, "Unidentified person via Decide");
});

test("closes record no answer, with a reason only when supplied", () => {
  for (const text of [undefined, "not needed"]) {
    const saved = record(item(3, { status: "closed", answer: { kind: "close", text, by: "person", revision: 1, at: 3 } }));
    assert.equal(saved.answer.text, text);
    assert.equal(saved.claim, `D-3 r1: Question 3? — Unidentified person closed without answering${text ? `: ${text}` : ""}`);
  }
});

test("corrections identify the latest reported claim or the delivered revision, not an unsent edit", () => {
  const d = item(1);
  const previous = d.answer!;
  d.history = [previous, { ...previous, revision: 2 }];
  d.answer = { ...previous, revision: 3, optionId: "no" };
  assert.equal(record(d).priorClaimRef, undefined);
  assert.equal(record(d).replacesRevision, undefined);
  d.delivery = { state: "queued", correction: true, replacesRevision: 2, answerRevision: 3 };
  assert.equal(record(d).replacesRevision, 2);
  assert.equal(record(d).priorClaimRef, undefined);
  d.effects = [2, 1].map((r) => ({ text: "Saved to Knowledge", ref: `knowledge:claim-id-${r}@r${r}`, answerRevision: r, at: 2 }));
  assert.equal(record(d).priorClaimRef, "knowledge:claim-id-2@r2");
  assert.doesNotMatch(formatAnswers([d]), /You already did/);
  d.answer = { ...previous, by: "agent" };
  assert.doesNotMatch(formatAnswers([d]), /Knowledge record/);
});

test("long answers and close reasons keep full multi-chunk evidence but bounded, Unicode-safe claims", () => {
  for (const kind of ["text", "close"] as const) {
    for (const text of ["x".repeat(48_000), "🌍".repeat(24_000), "a" + "🌍".repeat(24_000)]) {
      const saved = record(item(1, { answer: { kind, text, by: "person", revision: 1, at: 1 } }));
      assert.equal(saved.answer.text, text);
      assert.ok(Buffer.byteLength(JSON.stringify(saved)) > 48 * 1024);
      assert.ok(saved.claim.length <= 2048);
      assert.match(saved.claim, /… \(full answer in the attached record\)$/);
      assert.equal(Buffer.from(saved.claim).toString(), saved.claim);
      if (kind === "close") assert.match(saved.claim, /closed without answering/);
    }
  }
});
