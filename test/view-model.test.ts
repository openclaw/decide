import assert from "node:assert/strict";
import test from "node:test";
import type { DecisionView, TranscriptResult } from "../src/protocol.js";
import {
  age,
  anchorIndex,
  anchorScroll,
  answerFor,
  changeNotice,
  closeAnswer,
  delivery,
  inbox,
  initialChoice,
  remaining,
  sections,
  selectedRow,
  sessionBadge,
  sessionName,
  settledAction,
  shortcut,
  summary,
} from "../src/view-model/inbox.js";

function decision(id: string, patch: Partial<DecisionView> = {}): DecisionView {
  return {
    id,
    title: "What now?",
    context: "Need direction",
    revision: 1,
    status: "open",
    createdAt: 10,
    source: { sessionId: "session", sessionKey: "key", toolCallId: "call", agentId: "agent" },
    options: [
      { id: "other", label: "Keep", recommended: true },
      { id: "delete", label: "Delete", irreversible: true },
    ],
    urgency: "normal",
    blocking: false,
    delivery: { state: "none" },
    history: [],
    effects: [],
    ...patch,
  };
}
const answer = { revision: 2, kind: "option", by: "person", optionId: "other", at: 200 } as const;

test("open list sections rank waiting, urgency and oldest first; omit empty sections", () => {
  const data = inbox([
    decision("normal"),
    decision("urgent", { urgency: "high" }),
    decision("waiting", { blocking: true, urgency: "low" }),
    decision("older", { createdAt: 9 }),
  ]);
  assert.deepEqual(
    data.open.map((d) => d.id),
    ["waiting", "urgent", "older", "normal"],
  );
  assert.deepEqual(
    sections(data, "open").map((s) => s.title),
    ["Agents waiting on you", "When you have a moment"],
  );
  assert.deepEqual(sections(data, "done"), []);
  assert.equal(sections(inbox([decision("a")]), "open").length, 1);
});

test("prefer newest revision across lists, keep pending out of actionable rows", () => {
  const data = inbox([
    decision("a"),
    decision("b", {
      status: "pending",
      pending: {
        opId: "op",
        commitAt: 4000,
        answer,
        previous: { status: "open" },
      },
    }),
    decision("a", { status: "answered", revision: 2, answer }),
    decision("a"),
  ]);
  assert.equal(data.open.length, 0);
  assert.equal(data.done[0]?.revision, 2);
  assert.equal(data.pending[0]?.id, "b");
});

test("selection follows the same item on refresh and moves forward on removal, wrapping at the end", () => {
  const [a, b, c] = [decision("a"), decision("b"), decision("c")];
  assert.equal(selectedRow([b, a, c], "b", [a, b, c]), b);
  assert.equal(selectedRow([a, c], "b", [a, b, c]), c);
  assert.equal(selectedRow([a, b], "c", [a, b, c]), a);
  assert.equal(selectedRow([], "a", [a]), undefined);
});

test("recommend only safe options; explicit Send required for irreversible, including when recommended", () => {
  const d = decision("a");
  assert.deepEqual(answerFor(initialChoice(d), "", false), { kind: "option", optionId: "other" });
  d.options[0].irreversible = true;
  assert.equal(initialChoice(d), undefined);
  assert.equal(answerFor(d.options[0], "", false), undefined);
  assert.deepEqual(answerFor(d.options[0], "", true), { kind: "option", optionId: "other" });
  assert.equal(initialChoice(decision("b", { status: "answered", answer })), undefined);
});

test("free text and optional reason trim whitespace; no blank answer", () => {
  assert.deepEqual(answerFor("other", "  yes  ", false), { kind: "text", text: "yes" });
  assert.equal(answerFor("other", " \n ", true), undefined);
  assert.deepEqual(closeAnswer(" "), { kind: "close" });
  assert.deepEqual(closeAnswer(" not now "), { kind: "close", text: "not now" });
});

test("notices distinguish unsent, delivered, effects on current revision and conversation resolution", () => {
  const d = decision("a", { status: "answered", answer, delivery: { state: "queued" } });
  assert.match(changeNotice(d), /just replaces/);
  assert.equal(delivery(d), "Waiting to be sent.");
  assert.equal(delivery({ ...d, blocking: true }), delivery(d));
  d.delivery = { state: "sent", channel: "event" };
  d.effects.push({ answerRevision: 1, text: "Old effect", at: 0 });
  assert.match(changeNotice(d), /already has your answer/);
  assert.equal(settledAction(d), "change");
  d.effects.push({ answerRevision: 2, text: "Published.", at: 1 });
  assert.equal(
    changeNotice(d),
    "The agent already acted on this: Published. Your new answer goes to it as a correction. It will undo what it can and tell you what it can't.",
  );
  assert.match(changeNotice(decision("a", { answer: { ...answer, by: "agent" } })), /correction/);
});

test("new-session choices lock at commit and only link to a confirmed destination", () => {
  const d = decision("a", { status: "answered", answer, delivery: { state: "queued" } });
  d.options[0].startsSession = true;
  assert.equal(settledAction(d), undefined);
  assert.equal(delivery(d), "Waiting to be sent.");
  const sessionKey = "agent:agent:decide-d-1";
  d.delivery = { state: "undeliverable", channel: "new-session", newSessionKey: sessionKey };
  assert.equal(settledAction(d), undefined);
  d.delivery = { state: "sent", channel: "new-session" };
  d.options[0].startsSession = false;
  assert.equal(settledAction(d), undefined);
  assert.equal(delivery(d), "This answer started its own session. Make changes there.");
  d.delivery.newSessionKey = sessionKey;
  assert.deepEqual(settledAction(d), { sessionKey, agentId: d.source.agentId });
});

test("summaries use labels and readable copy rather than internal identifiers", () => {
  assert.equal(summary(decision("a", { answer })), "Keep");
  assert.equal(
    summary(decision("a", { answer: { ...answer, kind: "close", text: "Wait" } })),
    "Closed without answering: Wait",
  );
  assert.equal(sessionName(decision("a")), "Session · session");
  assert.equal(sessionName(decision("a", { sessionTitle: " Review " })), "Review");
  assert.equal(age(0, 60_000), "1m ago");
  assert.equal(age(0, 86_400_000), "1d ago");
});

test("Undo counts down from the server deadline, expiring at commitAt", () => {
  assert.deepEqual(
    [0, 999, 1000, 3999, 4000, 5000].map((t) => remaining(4000, t)),
    [4, 4, 3, 1, 0, 0],
  );
});

test("single-key actions skip text input and modified keys", () => {
  for (const key of ["j", "k", "c", "u", "x", "?", "r", "Enter"]) {
    assert.equal(shortcut(key, false, false), key);
    assert.equal(shortcut(key, true, false), undefined);
    assert.equal(shortcut(key, false, true), undefined);
  }
  assert.equal(shortcut("Enter", true, true), "submitText");
  assert.equal(shortcut("1", false, false), 0);
  assert.equal(shortcut("9", false, false), 8);
  assert.equal(shortcut("0", false, false), undefined);
});

test("conversation anchor matches tool call, never position or question; clamp scroll", () => {
  const result: TranscriptResult = {
    anchorFound: true,
    items: [
      { kind: "decision", decisionId: "a", title: "Same", toolCallId: "first" },
      { kind: "decision", decisionId: "b", title: "Same", toolCallId: "second" },
    ],
  };
  assert.equal(anchorIndex(result, "second"), 1);
  assert.equal(anchorIndex(result, "missing"), -1);
  assert.equal(anchorIndex({ ...result, anchorFound: false }, "second"), -1);
  assert.deepEqual(
    [50, 600, 1500].map((top) => anchorScroll(top, 300, 1600)),
    [0, 500, 1300],
  );
});

test("awaiting settlement is queued or running, not an uncertain replay", () => {
  const d = decision("a", { status: "answered", answer, delivery: {
    state: "uncertain", admitted: true, awaitingSettlement: true, channel: "event",
  } });
  assert.match(delivery(d), /Queued or running/);
  delete d.delivery.awaitingSettlement;
  assert.equal(delivery(d), "Delivery couldn’t be confirmed.");
});

test("an archived delivery shows its reason, including a failed launch notification", () => {
  const failure = { state: "undeliverable", error: "The session is archived." } as const;
  const d = decision("a", { status: "answered", answer, delivery: failure });
  assert.equal(delivery(d), failure.error);
  d.delivery = { state: "sent", channel: "new-session", sourceNotice: failure };
  assert.match(delivery(d), /started its own session.*archived/);
});

test("session badge counts only open decisions for the mounted session and agent", () => {
  const target = { sessionKey: "key", agentId: "agent" };
  const first = decision("a");
  const blocking = decision("b", { blocking: true });
  const pending = decision("c", {
    status: "pending", blocking: true,
    pending: { opId: "undo", commitAt: 4000, answer, previous: { status: "open" } },
  });
  const others = [
    pending,
    decision("d", { source: { ...first.source, sessionKey: "elsewhere" } }),
    decision("e", { source: { ...first.source, agentId: "elsewhere" }, blocking: true }),
    decision("f", { status: "answered", answer }),
  ];
  assert.deepEqual(sessionBadge([first, blocking, ...others], target), {
    label: "2 open · 1 blocking", ariaLabel: "Open Decide for this session: 2 open decisions, 1 blocking", blocking: 1,
  });
  assert.deepEqual(sessionBadge([first, ...others], target), {
    label: "1 open", ariaLabel: "Open Decide for this session: 1 open decision", blocking: 0,
  });
  assert.equal(sessionBadge(others, target), undefined);
});

test("session badge renders nothing for an empty or unidentified session", () => {
  assert.equal(sessionBadge([], { sessionKey: "key", agentId: "agent" }), undefined);
  assert.equal(sessionBadge([decision("a")], { sessionKey: "key" }), undefined);
});
