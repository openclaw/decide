import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAnswers, formatNewSession } from "../src/format.js";
import { normalizeTranscript } from "../src/transcript.js";
import type { Decision } from "../src/types.js";

const decision: Decision = {
  id: "D-4",
  revision: 3,
  source: { agentId: "main", sessionKey: "agent:main:origin", sessionId: "s-1", toolCallId: "tc-1" },
  title: "Start a follow-up session to write a haiku?",
  context: "Follow-up work.",
  options: [
    { id: "start", label: "Start a session", startsSession: true, recommended: true },
    { id: "skip", label: "Skip" },
  ],
  blocking: false,
  urgency: "normal",
  createdAt: 1,
  status: "answered",
  answer: { revision: 1, kind: "option", optionId: "start", by: "person", at: 2 },
  history: [],
  delivery: { state: "queued", answerRevision: 1 },
  effects: [],
};

test("new-session text tells the agent it is the started session", () => {
  const text = formatNewSession(decision);
  assert.match(text, /You are that new session/);
  assert.match(text, /do not create another session/);
  assert.match(text, /Question \(D-4\): "Start a follow-up session to write a haiku\?"/);
  assert.match(text, /Person's answer: "Start a session"/);
});

test("the first launch message alone carries the person's attribution, evidence and claim", () => {
  const launch = { ...decision, answer: { ...decision.answer!, committedAt: 3000,
    person: { profileId: "alice", displayName: "Alice Smith" } } };
  const lines = formatNewSession(launch).split("\n").filter((line) => line.startsWith("Knowledge record: "));
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0].slice("Knowledge record: ".length));
  assert.equal(record.attribution, "Alice Smith via Decide");
  assert.equal(record.answer.optionId, "start");
  assert.equal(record.claim, `D-4 r1: ${launch.title} — Alice Smith chose: Start a session`);
  assert.doesNotMatch(formatAnswers([launch]), /Knowledge record:/);
});

test("launch excerpts preserve the readable request but omit the private Knowledge record", () => {
  const content = formatNewSession({ ...decision, answer: {
    ...decision.answer!, person: { profileId: "private-profile-id", displayName: "Alice Smith" },
  } });
  assert.match(content, /Knowledge record: .*private-profile-id/);
  const ordinary = "My notes:\nKnowledge record: keep this line";
  const { items } = normalizeTranscript([
    { role: "user", content, timestamp: 42 },
    { role: "user", content: ordinary },
  ], []);
  assert.deepEqual(items, [
    { kind: "user", text: content.split("\nKnowledge record: ")[0], at: 42 },
    { kind: "user", text: ordinary },
  ]);
});
