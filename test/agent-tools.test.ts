import assert from "node:assert/strict";
import { test } from "node:test";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { createAgentHandlers } from "../src/agent-tools.js";
import { DecisionConflictError, DecisionRuleError, DecisionStoreFullError } from "../src/decisions-api.js";
import type { DeliveryEngine } from "../src/delivery.js";
import { caller, fakeDecisions, item } from "./delivery-fixture.js";

const input = { title: "Proceed?", context: "Reasons", options: item(1).options, blocking: true };
const tool = { source: "tool", tool: { ...caller, runId: "run" }, toolCallId: "call" } as FeatureInvocationContext;
function setup() {
  const { decisions } = fakeDecisions();
  const handlers = createAgentHandlers({ decisions, delivery: {} as DeliveryEngine });
  return { decisions, handlers };
}

test("all agent operations reject non-tool calls and incomplete admitted identities", async () => {
  const { handlers } = setup();
  for (const source of ["command", "session-action"]) {
    const context = { source } as FeatureInvocationContext;
    await assert.rejects(async () => handlers.add(input, context), /only from a tool/);
    await assert.rejects(async () => handlers.resolve({ id: "D-1", summary: "Go" }, context), /only from a tool/);
    await assert.rejects(async () => handlers.update({ id: "D-1", context: "New" }, context), /only from a tool/);
  }
  for (const key of ["sessionKey", "sessionId", "agentId"]) {
    const missing = { ...tool, tool: { ...caller, [key]: "" } } as FeatureInvocationContext;
    await assert.rejects(async () => handlers.add(input, missing), /current turn/);
  }
});

test("tool context supplies source and caller; effective blocking and dedupe are returned", async () => {
  const { decisions, handlers } = setup();
  decisions.create = async (params) => {
    assert.deepEqual(params, { ...input, urgency: "normal", source: { ...caller, runId: "run", toolCallId: "call" } });
    return { decision: item(1), deduped: true };
  };
  const result = await handlers.add(input, tool);
  assert.equal(result.blocking, false);
  assert.equal(result.deduped, true);
  assert.match(result.note!, /advisory/);
  decisions.agentResolve = async (...args) => {
    assert.deepEqual(args, ["D-1", caller, "Go"]);
    return item(1);
  };
  decisions.agentUpdate = async (...args) => {
    assert.deepEqual(args, ["D-1", caller, { effects: [{ text: "Done" }] }]);
    return item(1);
  };
  const expected = { id: "D-1", status: "answered" };
  assert.deepEqual(await handlers.resolve({ id: "D-1", summary: "Go" }, tool), expected);
  assert.deepEqual(await handlers.update({ id: "D-1", effects: [{ text: "Done" }] }, tool), expected);
});

test("domain rejections are actionable without exposing decision content", async () => {
  const { decisions, handlers } = setup();
  decisions.create = async () => { throw new DecisionStoreFullError(); };
  decisions.agentResolve = async () => { throw new DecisionRuleError("Not from this session"); };
  decisions.agentUpdate = async () => { throw new DecisionConflictError("D-1"); };
  await assert.rejects(async () => handlers.add(input, tool), /Decide is full/);
  await assert.rejects(async () => handlers.resolve({ id: "D-1", summary: "Go" }, tool), /Not from this session/);
  await assert.rejects(async () => handlers.update({ id: "D-1", context: "New" }, tool), /D-1 changed/);
});
