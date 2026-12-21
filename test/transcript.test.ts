import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTranscript } from "../src/transcript.js";
import { anchorIndex } from "../src/view-model/inbox.js";
import { caller, item } from "./delivery-fixture.js";

const parent = "toolu_01Rd9WdN9srBupCUzEn5EZpR";
const nested = (n: number) => `tool_call:${parent}:decision_add:${n}`;
const decision = (n: number, toolCallId = nested(n)) =>
  item(n, { source: { ...caller, toolCallId } });
const dispatch = (id = parent, tool = "decision_add") => ({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      id,
      name: "dispatch_action",
      arguments: { id: tool, args: { hidden: true } },
    },
  ],
});
const custom = (n: number) => ({
  role: "custom",
  customType: "openclaw.nested-tool.v1",
  details: {
    toolName: "decision_add",
    toolCallId: nested(n),
    parentToolCallId: parent,
    result: "hidden",
  },
});

test("deferred calls anchor on the parent or the exact child, ordered numerically without duplicates", () => {
  const messages = [dispatch(), custom(2), custom(10), { role: "toolResult", toolCallId: parent }];
  const rows = [decision(10), decision(2)];
  for (const [anchor, index] of [
    [parent, 0],
    [nested(2), 0],
    [nested(10), 1],
    [nested(1), -1],
  ] as const) {
    const result = normalizeTranscript(messages, rows, anchor);
    assert.equal(result.anchorFound, index !== -1);
    assert.equal(anchorIndex(result, anchor), index);
    assert.deepEqual(
      result.items,
      [2, 10].map((n) => ({
        kind: "decision",
        decisionId: `D-${n}`,
        toolCallId: nested(n),
        title: `Question ${n}?`,
      })),
    );
  }
});

test("parent ids work directly; custom-only activity can recover the nested decision", () => {
  const direct = normalizeTranscript([dispatch()], [decision(1, parent)], parent);
  assert.equal(anchorIndex(direct, parent), 0);
  const child = normalizeTranscript([custom(1)], [decision(1)], nested(1));
  assert.equal(anchorIndex(child, nested(1)), 0);
  const sanitized = normalizeTranscript(
    [dispatch("a|b")],
    [decision(1, "tool_call:a_b:decision_add:1")],
    "a|b",
  );
  assert.equal(anchorIndex(sanitized, "a|b"), 0);
});

test("custom-only siblings are emitted in call order even when results arrive in reverse", () => {
  const result = normalizeTranscript(
    [custom(10), custom(2)],
    [decision(10), decision(2)],
    nested(10),
  );
  assert.equal(anchorIndex(result, nested(10)), 1);
  assert.deepEqual(
    result.items.map((entry) => entry.kind === "decision" && entry.decisionId),
    ["D-2", "D-10"],
  );
});

test("unrelated dispatches, lookalike ids and arbitrary custom messages cannot create anchors", () => {
  const result = normalizeTranscript(
    [
      dispatch(parent, "read"),
      dispatch(`${parent}2`),
      { ...custom(1), customType: "different" },
      { role: "user", content: "Still visible" },
    ],
    [decision(1)],
    nested(1),
  );
  assert.deepEqual(result, {
    anchorFound: false,
    items: [
      { kind: "gap", count: 2 },
      { kind: "user", text: "Still visible" },
    ],
  });
});

test("strip internal, escaped and runtime envelopes across text parts without swallowing the task", () => {
  const block =
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nsecret\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
  const escaped = "[[OPENCLAW_INTERNAL_CONTEXT_BEGIN]]hidden[[OPENCLAW_INTERNAL_CONTEXT_END]]";
  const text = (text: string) => ({ type: "text", text });
  const result = normalizeTranscript(
    [
      {
        role: "user",
        content: `[Fri 2026-12-18 02:07 PST] ${block}\n\nTask\n\n${escaped}\n[message_id: 42]`,
      },
      {
        role: "user",
        content: [
          text("[[OPENCLAW_INTERNAL_CONTEXT_BEGIN]]private"),
          text("more[[OPENCLAW_INTERNAL_CONTEXT_END]]"),
        ],
      },
      {
        role: "user",
        content: `OpenClaw runtime context:\ninternal\nEnd OpenClaw runtime context.\n${block}`,
      },
      { role: "user", content: `${block}Decisions resolved in Decide:\n- D-1 → Yes\nKnowledge record: {"id":"D-1"}` },
      { role: "user", content: "[Keep] visible<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>truncated" },
    ],
    [],
  );
  assert.deepEqual(result.items, [
    { kind: "user", text: "Task" },
    { kind: "delivery", text: "Decisions resolved in Decide:\n- D-1 → Yes" },
    { kind: "user", text: "[Keep] visible" },
  ]);
});
