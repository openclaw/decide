import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { registerGatewayMethods } from "../src/gateway-methods.js";
import {
  DecideMethods,
  type AnswerResult,
  type GetResult,
  type ListResult,
  type TranscriptResult,
} from "../src/protocol.js";
import { decisionList } from "../src/ranking.js";
import { normalizeTranscript } from "../src/transcript.js";
import { DECISION_STORE_CAPACITY, type Decision } from "../src/types.js";
import { caller, fixture, input } from "./core-fixtures.js";

type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type Request = Parameters<Handler>[0];
function gateway(messages: unknown[] = [], readPersonProfileId?: () => string | undefined) {
  const f = fixture();
  const handlers = new Map<string, Handler>();
  const reads: unknown[] = [];
  const titleReads: unknown[] = [];
  const sessions = new Map<string, { sessionId: string; displayName?: string; label?: string }>();
  const api = {
    config: { session: { store: "custom" } },
    registerGatewayMethod(name: string, handler: Handler, options: unknown) {
      assert.deepEqual(options, { scope: "operator.admin" });
      handlers.set(name, handler);
    },
    runtime: {
      agent: {
        session: {
          resolveStorePath(store: string, { agentId }: { agentId: string }) {
            return `${store}/${agentId}`;
          },
          async listSessionEntriesByKeyAsync(params: {
            agentId: string; keySelection: { keys: string[] };
          }) {
            titleReads.push(params);
            if (params.agentId === "unavailable") throw new Error("missing store");
            return params.keySelection.keys.flatMap((sessionKey) => {
              const entry = sessions.get(sessionKey);
              return entry ? [{ sessionKey, entry }] : [];
            });
          },
        },
      },
      subagent: {
        async getSessionMessages(params: unknown) {
          reads.push(params);
          return { messages };
        },
      },
    },
  } as unknown as OpenClawPluginApi;
  registerGatewayMethods(api, f, readPersonProfileId);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(DecideMethods).sort());
  async function request<T = unknown>(
    name: string,
    params: Record<string, unknown>,
    expectedError?: string,
    profile?: { profileId: string; displayName: string | null },
  ) {
    const responses: Parameters<Request["respond"]>[] = [];
    const respond: Request["respond"] = (...args) => {
      responses.push(args);
    };
    await handlers.get(name)!({
      params, respond, client: profile ? { authenticatedUserProfile: profile } : null,
    } as Request);
    assert.equal(responses.length, 1);
    const [ok, payload, error] = responses[0];
    assert.equal(error?.code, expectedError, error?.message);
    assert.equal(ok, !expectedError);
    if (expectedError) assert.equal(payload, undefined);
    return payload as T;
  }
  return { ...f, request, reads, titleReads, sessions };
}

const fallback = (d: Decision) => ({ ...d, sessionTitle: "Session · physical" });

test("admin methods get, answer, undo, commit now, and change use the same op/revision guards", async () => {
  const { request, add } = gateway();
  const d = await add();
  const { id } = d;
  assert.deepEqual(await request("decide.get", { id }), { decision: fallback(d) });
  const params = { id, expectedRevision: 1, answer: { kind: "text", text: "OK" } };
  const first = await request<AnswerResult>("decide.answer", params);
  assert.equal(first.commitAt, 5000);
  assert.equal(first.opId, first.decision.pending!.opId);
  await request("decide.answer", params, "CONFLICT");
  await request("decide.undo", { id, opId: "wrong" }, "CONFLICT");
  const undone = await request<GetResult>("decide.undo", { id, opId: first.opId });
  assert.deepEqual(undone.decision, { ...d, revision: 3 });
  const second = await request<AnswerResult>("decide.answer", { ...params, expectedRevision: 3 });
  const done = await request<GetResult>("decide.commitNow", { id, opId: second.opId });
  assert.equal(done.decision.status, "answered");
  const change = await request<AnswerResult>("decide.answer", {
    id,
    expectedRevision: 5,
    answer: { kind: "close", text: "changed" },
  });
  assert.equal(change.decision.pending!.answer.revision, 2);
});

test("only the admitted person and a matching authenticated name follow each answer revision", async () => {
  let personId: string | undefined = "alice";
  const { request, add } = gateway([], () => personId);
  const { id } = await add();
  const profile = { profileId: "alice", displayName: " Alice Smith " };
  const params = { id, expectedRevision: 1, answer: { kind: "close" } };
  await request("decide.answer", { ...params, answer: { ...params.answer, person: profile } }, "INVALID_REQUEST");
  const first = await request<AnswerResult>("decide.answer", params, undefined, profile);
  personId = "bob";
  const done = await request<GetResult>("decide.commitNow", { id, opId: first.opId });
  assert.deepEqual(done.decision.answer?.person, { profileId: "alice", displayName: "Alice Smith" });
  const change = await request<AnswerResult>("decide.answer", { ...params, expectedRevision: 3 }, undefined, profile);
  const changed = await request<GetResult>("decide.commitNow", { id, opId: change.opId });
  assert.deepEqual(changed.decision.history[0].person, done.decision.answer?.person);
  assert.deepEqual(changed.decision.answer?.person, { profileId: "bob" });
  personId = undefined;
  const unknown = await request<AnswerResult>("decide.answer", { ...params, expectedRevision: 5 }, undefined, profile);
  assert.equal(unknown.decision.pending?.answer.person, undefined);
});

test("missing records and malformed wire params fail without mutating or reading history", async () => {
  const { request, add, decisions, reads } = gateway();
  const d = await add();
  await request("decide.get", { id: "D-500" }, "NOT_FOUND");
  await request("decide.list", { view: "everything" }, "INVALID_REQUEST");
  await request("decide.transcript", { sessionKey: "" }, "INVALID_REQUEST");
  await request("decide.undo", { id: d.id }, "INVALID_REQUEST");
  for (const answer of [
    null,
    {},
    { kind: "text", text: "  " },
    { kind: "option", optionId: "other" },
    { kind: "close", text: 4 },
    { kind: "close", by: "agent" },
  ]) {
    await request("decide.answer", { id: d.id, expectedRevision: 1, answer }, "INVALID_REQUEST");
  }
  await request("decide.answer", { id: d.id, answer: { kind: "close" } }, "INVALID_REQUEST");
  assert.deepEqual(reads, []);
  assert.deepEqual(await decisions.get(d.id), d);
});

test("blocking, urgency, age order; pending remains open; done uses time settled or withdrawn", async () => {
  const { request, add, decisions, clock } = gateway();
  const high = { urgency: "high" } as const;
  const a = await add("a", caller, { blocking: false, ...high });
  clock.time++;
  const b = await add("b", caller, { urgency: "low" });
  const c = await add("c", caller, high);
  clock.time++;
  const d = await add("d", caller, high);
  const e = await add("e", { ...caller, sessionKey: "elsewhere" });
  const p = await decisions.answer(d.id, 1, { kind: "close" });
  const pending = { ...p };
  assert.deepEqual(await request("decide.list", { view: "open" }), {
    decisions: [c, pending, e, b, a].map(fallback),
    storeFull: false,
  });
  const closed = await decisions.commit(d.id, p.pending!.opId);
  clock.time++;
  const resolved = await decisions.agentResolve(c.id, caller, "yes");
  clock.time++;
  const withdrawn = await decisions.agentUpdate(b.id, caller, { withdraw: { reason: "gone" } });
  assert.deepEqual(await request("decide.list", { view: "done" }), {
    decisions: [withdrawn, resolved, closed].map(fallback),
    storeFull: false,
  });
  assert.deepEqual(await request("decide.list", { view: "open", sessionKey: caller.sessionKey }), {
    decisions: [fallback(a)],
    storeFull: false,
  });
  assert.deepEqual(
    decisionList(Array(DECISION_STORE_CAPACITY).fill(e), {
      view: "done",
      sessionKey: caller.sessionKey,
    }),
    { decisions: [], storeFull: true },
  );
});

test("admin reads batch titles by agent, prefer display names, and refresh without persisting", async () => {
  const { request, add, decisions, sessions, titleReads } = gateway();
  const d = await add();
  await add("second");
  await add("label", { ...caller, sessionKey: "agent:main:label" });
  await add("missing", { ...caller, agentId: "unavailable", sessionKey: "agent:unavailable:demo" });
  const entry = { sessionId: caller.sessionId, displayName: "  Inbox review  ", label: "Ignored" };
  sessions.set(caller.sessionKey, entry);
  sessions.set("agent:main:label", { sessionId: caller.sessionId, displayName: " ", label: " Demo " });
  const pending = await decisions.answer(d.id, 1, { kind: "close" });
  const list = await request<ListResult>("decide.list", { view: "open" });
  assert.deepEqual(list.decisions.map((row) => row.sessionTitle), [
    "Inbox review", "Inbox review", "Demo", "Session · physical",
  ]);
  assert.deepEqual(titleReads, [
    {
      agentId: "main", storePath: "custom/main",
      keySelection: { kind: "exact", keys: [caller.sessionKey, "agent:main:label"] },
    },
    {
      agentId: "unavailable", storePath: "custom/unavailable",
      keySelection: { kind: "exact", keys: ["agent:unavailable:demo"] },
    },
  ]);
  entry.displayName = "Renamed";
  const get = await request<GetResult>("decide.get", { id: d.id });
  assert.equal(get.decision.sessionTitle, "Renamed");
  const transcript = await request<TranscriptResult>("decide.transcript", {
    agentId: caller.agentId, sessionKey: caller.sessionKey, anchorToolCallId: d.source.toolCallId,
  });
  assert.equal(transcript.sessionTitle, "Renamed");
  assert.equal(titleReads.length, 4);
  assert.deepEqual(await decisions.get(d.id), pending);
});

test("a reused session key never supplies a replacement session’s title", async () => {
  const { request, add, sessions } = gateway();
  const sessionId = "3609a4fd-83f8-415d-87cc-f26aaf956391";
  const { id } = await add("old", { ...caller, sessionId });
  sessions.set(caller.sessionKey, { sessionId: "replacement", displayName: "Wrong session" });
  const result = await request<GetResult>("decide.get", { id });
  assert.equal(result.decision.sessionTitle, "Session · 3609a4fd");
});

const tool = (name: string, id: string) => ({
  type: "toolCall",
  name,
  id,
  arguments: { secret: "omit" },
});
const result = (toolName: string, toolCallId: string) => ({
  role: "toolResult",
  toolName,
  toolCallId,
  isError: false,
  content: [{ type: "text", text: "hidden" }],
});
const delivery = 'Decisions resolved in Decide:\n- D-1 "Where should this go?" → Here';
const messages = [
  { role: "system", content: "internal" },
  { role: "user", content: "Please check", timestamp: 123 },
  { role: "assistant", content: [{ type: "thinking", thinking: "internal" }, tool("read", "r")] },
  result("read", "r"),
  { role: "assistant", content: [tool("exec", "x")] },
  result("exec", "x"),
  {
    role: "assistant",
    content: [{ type: "text", text: "Two places." }, tool("decision_add", "tc-1")],
    timestamp: 125,
  },
  result("decision_add", "tc-1"),
  {
    role: "user",
    content: [
      { type: "text", text: delivery },
      { type: "image", data: "hidden" },
    ],
    timestamp: 130,
  },
  { role: "assistant", content: "Done" },
  null,
];

test("transcript reads in request, anchors only mapped calls, never returns internals or tool payloads", async () => {
  const { reads, request, add } = gateway(messages);
  const d = await add();
  assert.deepEqual(reads, []);
  const params = {
    agentId: caller.agentId,
    sessionKey: caller.sessionKey,
    anchorToolCallId: "tc-1",
  };
  const actual = await request<TranscriptResult>("decide.transcript", params);
  assert.deepEqual(reads, [{ sessionKey: caller.sessionKey, limit: 200 }]);
  assert.deepEqual(actual, {
    sessionTitle: "Session · physical",
    anchorFound: true,
    items: [
      { kind: "user", text: "Please check", at: 123 },
      { kind: "gap", count: 2 },
      { kind: "agent", text: "Two places.", at: 125 },
      { kind: "decision", decisionId: d.id, title: input.title, toolCallId: "tc-1" },
      { kind: "delivery", text: delivery, at: 130 },
      { kind: "agent", text: "Done" },
    ],
  });
  const other = await request<TranscriptResult>("decide.transcript", {
    ...params,
    sessionKey: "elsewhere",
  });
  assert.equal(other.anchorFound, false);
  assert.equal(
    other.items.some((item) => item.kind === "decision"),
    false,
  );
  assert.deepEqual(normalizeTranscript([result("decision_add", "tc-1")], [d], "tc-1"), {
    items: [{ kind: "gap", count: 1 }],
    anchorFound: false,
  });
});

test("inline reads match only the originating session and exact child invocation", async () => {
  const { request, add } = gateway();
  const toolCallId = "tool_call:outer:decision_add:1";
  const d = await add(toolCallId);
  const source = { sessionKey: caller.sessionKey, agentId: caller.agentId, toolCallId };
  assert.deepEqual(await request("decide.get", { id: d.id, source }), { decision: fallback(d) });
  for (const patch of [{ toolCallId: "outer" }, { sessionKey: "elsewhere" }, { agentId: "other" }]) {
    await request("decide.get", { id: d.id, source: { ...source, ...patch } }, "NOT_FOUND");
  }
});

test("receipt reads bind committed revisions to one source and project only their live effects", async () => {
  const { request, add, decisions } = gateway();
  const d = await add();
  const payload = { sessionKey: caller.sessionKey, agentId: caller.agentId, members: [{ id: d.id, answerRevision: 1 }] };
  const pending = await decisions.answer(d.id, d.revision, { kind: "option", optionId: "here" });
  await request("decide.receipt", payload, "NOT_FOUND");
  const first = await decisions.commit(d.id, pending.pending!.opId);
  const sent = await decisions.setDelivery(d.id, first.revision, { state: "sent", channel: "event" });
  const item = { id: d.id, title: d.title, answer: "Here", effects: [] };
  assert.deepEqual(await request("decide.receipt", payload), [item]);
  const updated = await decisions.agentUpdate(d.id, caller, { effects: [{ text: "First effect" }] });
  assert.equal(updated.revision, sent.revision + 1);
  const change = await decisions.answer(d.id, updated.revision, { kind: "text", text: "Something else" });
  await decisions.commit(d.id, change.pending!.opId);
  await decisions.agentUpdate(d.id, caller, { effects: [{ text: "New effect" }] });
  assert.deepEqual(await request("decide.receipt", payload), [{ ...item, effects: ["First effect"] }]);
  for (const patch of [{ sessionKey: "elsewhere" }, { agentId: "elsewhere" }, { members: [{ id: d.id, answerRevision: 3 }] }]) {
    await request("decide.receipt", { ...payload, ...patch }, "NOT_FOUND");
  }
  await request("decide.receipt", { ...payload, members: [] }, "INVALID_REQUEST");
  await request("decide.receipt", { ...payload, members: Array(101).fill(payload.members[0]) }, "INVALID_REQUEST");
});
