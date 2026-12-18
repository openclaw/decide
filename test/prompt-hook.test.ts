import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { registerPromptHook } from "../src/prompt-hook.js";
import { caller, fakeDecisions, item } from "./delivery-fixture.js";
import type { Decision } from "../src/types.js";

function setup(...items: Decision[]) {
  const store = fakeDecisions(...items);
  type Hook = (event: object, context: object) => Promise<{ prependContext: string } | undefined>;
  const hooks = new Map<string, Hook>();
  const kicks: string[] = [];
  let subscription!: { phases: string[]; streams: string[]; payload: string; handle: (event: object) => Promise<void> };
  const api = {
    config: {}, runContext: { setRunContext() { return true; } },
    on(name: string, hook: Hook) { hooks.set(name, hook); },
    agent: { events: { registerAgentEventSubscription(input: typeof subscription) { subscription = input; } } },
  } as unknown as OpenClawPluginApi;
  registerPromptHook(api, { decisions: store.decisions, delivery: {
    service: { id: "test", apiVersion: 2, start() {} }, cancelSession() {}, kick(key) { kicks.push(key); },
  } });
  const build = async (runId?: string, patch = {}) =>
    (await hooks.get("before_prompt_build")!({}, { ...caller, runId, ...patch }))?.prependContext;
  const finish = (runId: string, phase: string) => subscription.handle({ ...caller, runId, data: { phase, executionSettled: true } });
  return { ...store, hooks, kicks, subscription, build, finish };
}

test("prompt lists only current physical session, reserves passive answers in order, and settles by run", async () => {
  const { rows, subscription, build, finish, kicks } = setup(
    item(3, { status: "open", blocking: true, answer: undefined, delivery: { state: "none" } }),
    item(2, { delivery: { state: "uncertain", channel: "prompt", runId: "failed" } }), item(1),
    item(4, { source: { ...item(4).source, sessionId: "old" } }),
    item(5, { delivery: { state: "queued", channel: "event", batchId: "frozen" } }),
    item(6, { source: { ...item(6).source, sessionKey: "other" } }),
    item(7, { status: "pending" }),
  );
  assert.equal(subscription.payload, "metadata");
  assert.deepEqual(subscription.streams, ["lifecycle"]);
  assert.deepEqual(subscription.phases, ["end", "error"]);
  assert.match((await build())!, /D-3 \(blocking\)/);
  assert.equal(rows.get("D-1")!.delivery.state, "queued");
  const prompt = (await build("r1"))!;
  assert.match(prompt, /D-3 \(blocking\) "Question 3\?"/);
  assert.match(prompt, /Decisions resolved in Decide:\n- D-1 .*\n- D-2 /);
  assert.doesNotMatch(prompt, /D-[4567]/);
  assert.equal(kicks[0], caller.sessionKey);
  const claim = rows.get("D-1")!.delivery;
  assert.ok(claim.batchId);
  assert.equal(claim.batchId, rows.get("D-2")!.delivery.batchId);
  assert.equal(claim.state, "in-prompt");
  assert.equal(claim.runId, "r1");
  assert.equal(await build("r1"), prompt);
  await finish("unrelated", "end");
  assert.equal(rows.get("D-1")!.delivery.state, "in-prompt");
  await finish("r1", "error");
  assert.equal(rows.get("D-1")!.delivery.state, "uncertain");
  assert.equal(await build("r2"), prompt);
  await finish("r1", "end");
  assert.equal(rows.get("D-1")!.delivery.state, "in-prompt");
  await finish("r2", "end");
  assert.equal(rows.get("D-1")!.delivery.state, "sent");
  assert.equal(rows.get("D-2")!.delivery.channel, "prompt");
  assert.doesNotMatch((await build("r3"))!, /D-1|D-2/);
});

test("prompt cannot claim a waking batch, a new-session answer, or a preview", async () => {
  const { build, rows, kicks } = setup(item(1), item(2, { blocking: true }));
  assert.equal(await build("r1"), undefined);
  assert.deepEqual(kicks, [caller.sessionKey]);
  assert.equal(rows.get("D-1")!.delivery.state, "queued");
  const fresh = setup(item(3, { options: [{ id: "yes", label: "Go", startsSession: true }] }));
  assert.equal(await fresh.build("r1"), undefined);
  assert.equal(await setup(item(1)).build("r1", { hookInvocation: { cacheOnly: true } }), undefined);
});

test("only retirement events withdraw the ended physical session", async () => {
  const { hooks, rows } = setup(item(1, { status: "open" }), item(2));
  const end = hooks.get("session_end")!;
  await end({ ...caller, reason: "restart" }, {});
  assert.equal(rows.get("D-1")!.status, "open");
  await end({ ...caller, reason: "deleted" }, {});
  assert.equal(rows.get("D-1")!.status, "withdrawn");
  assert.equal(rows.get("D-2")!.delivery.state, "undeliverable");
});

test("the asking session hears once that an answer started a new session", async () => {
  const started = item(8, {
    options: [{ id: "yes", label: "Start a session", startsSession: true }, { id: "no", label: "Skip" }],
    delivery: { state: "sent", channel: "new-session", answerRevision: 1, newSessionKey: "agent:main:decide-d-8" },
  });
  const { rows, build, finish } = setup(started);
  const prompt = (await build("r1"))!;
  assert.match(prompt, /started new sessions[\s\S]*D-8 "Question 8\?" → "Start a session"; new session: agent:main:decide-d-8/);
  assert.equal(rows.get("D-8")!.delivery.sourceNotified, undefined);
  assert.equal(await build("r1"), prompt);
  assert.equal(await build("r2"), undefined);
  await finish("r1", "end");
  assert.equal(rows.get("D-8")!.delivery.sourceNotified, true);
  assert.equal(rows.get("D-8")!.delivery.state, "sent");
  assert.equal(await build("r2"), undefined);
});
