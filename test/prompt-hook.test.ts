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
    on(name: string, hook: Hook) { hooks.set(name, hook); },
    agent: { events: { registerAgentEventSubscription(input: typeof subscription) { subscription = input; } } },
  } as unknown as OpenClawPluginApi;
  registerPromptHook(api, { decisions: store.decisions, delivery: {
    service: { id: "test", apiVersion: 2, start() {} }, cancelSession() {}, kick(key) { kicks.push(key); },
  } });
  const build = async (runId?: string, patch = {}) =>
    (await hooks.get("before_prompt_build")!({}, { ...caller, runId, ...patch }))?.prependContext;
  return { ...store, hooks, kicks, build };
}

test("prompt lists only open decisions in the current physical session, without claiming or dispatching answers", async () => {
  const open = { status: "open", answer: undefined, delivery: { state: "none" } } as const;
  const { changes, build, kicks } = setup(
    item(3, { ...open, blocking: true }),
    item(2, { delivery: { state: "uncertain", channel: "prompt", runId: "failed" } }), item(1),
    item(4, { ...open, source: { ...item(4).source, sessionId: "old" } }),
    item(5, { blocking: true, delivery: { state: "queued", channel: "event", batchId: "frozen" } }),
    item(6, { ...open, source: { ...item(6).source, sessionKey: "other" } }),
    item(7, { status: "pending" }),
    item(8, { delivery: { state: "sent", channel: "new-session", newSessionKey: "agent:main:decide-d-8" } }),
    item(9, { ...open, source: { ...item(9).source, agentId: "other" } }),
    item(10, { ...open }),
  );
  const prompt = (await build("r1"))!;
  assert.match(prompt, /D-3 \(blocking\) "Question 3\?"/);
  assert.match(prompt, /D-10 \(advisory\)/);
  assert.doesNotMatch(prompt, /D-[12456789] |resolved in Decide|started a new session/);
  assert.equal(await build(), prompt);
  assert.equal(await build("r1"), prompt);
  assert.deepEqual(changes, []);
  assert.deepEqual(kicks, []);
});

test("previews, missing identity and sessions with no open decisions have no prompt note", async () => {
  const { build } = setup(item(1, { status: "open" }));
  assert.equal(await build("r1", { hookInvocation: { cacheOnly: true } }), undefined);
  assert.equal(await build("r1", { sessionId: undefined }), undefined);
  assert.equal(await setup(item(2)).build("r1"), undefined);
  await assert.rejects(build("r1", { hookInvocation: { assertActive() { throw new Error("expired"); } } }), /expired/);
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
