import assert from "node:assert/strict";
import test from "node:test";
import type { OpenClawPluginApi, OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { Check } from "typebox/value";
import plugin from "../src/index.js";
import { caller, fixture, input } from "./core-fixtures.js";

const { source, ...question } = input;
const names = ["decision_add", "decision_resolve", "decision_update"];

function setup() {
  const { store, decisions } = fixture();
  const events: string[] = [];
  const registrations: { factory: OpenClawPluginToolFactory; options: { names: string[]; promptGuidance: string } }[] = [];
  const hooks: string[] = [];
  const descriptors: unknown[] = [];
  plugin.register({
    id: "decide",
    registrationMode: "full",
    runtime: {
      system: {},
      state: {
        openKeyedStoreV2({ namespace }: { namespace: string }) {
          return namespace === "decisions" ? store.decisions : store.catalog;
        },
      },
    },
    agent: { events: { registerAgentEventSubscription() {} } },
    session: { controls: {
      registerSessionAction() {},
      registerControlUiDescriptor(value: unknown) { descriptors.push(value); },
    } },
    inlineView(viewId: string, payload: unknown, { version, summary }: { version: number; summary: string }) {
      return {
        content: [{ type: "text", text: summary }],
        details: { pluginInlineView: { pluginId: "decide", viewId, payload, version, summary } },
      };
    },
    registerGatewayMethod() {},
    registerService(service: { id: string; start: (ctx: object) => void }) {
      if (service.id === "decide:feature-events") {
        service.start({ gatewayEvents: { emit: (event: string) => events.push(event) } });
      }
    },
    on(name: string) { hooks.push(name); },
    registerTool(factory: OpenClawPluginToolFactory, options: (typeof registrations)[number]["options"]) {
      registrations.push({ factory, options });
    },
  } as unknown as OpenClawPluginApi);
  assert.equal(registrations.length, 1);
  const { factory, options } = registrations[0];
  function tools(context: Parameters<OpenClawPluginToolFactory>[0] = caller) {
    const result = factory(context);
    assert.ok(Array.isArray(result));
    assert.deepEqual(result.map((tool) => tool.name), names);
    return result;
  }
  return { options, tools, hooks, decisions, events, descriptors };
}

test("one named factory supplies stable system guidance; only the open-decisions prompt hook remains", () => {
  const { options, hooks, tools } = setup();
  assert.deepEqual(options.names, names);
  assert.deepEqual(getToolPluginMetadata(plugin)?.tools.map((t) => t.name), names);
  assert.equal(hooks.filter((name) => name === "before_prompt_build").length, 1);
  const text = options.promptGuidance;
  assert.ok(text.split(/\s+/).length < 170);
  assert.match(text, /silently if Knowledge tools are unavailable/);
  assert.match(text, /knowledge_attach.*sequential chunks, ≤48 KiB decoded each/);
  assert.match(text, /knowledge_attach.*evidence.*attribution.*knowledge_create_claim.*claim_kind: decision, assertion_origin: source/);
  assert.match(text, /knowledge_correct.*full replacement.*never duplicate/);
  assert.match(text, /decision_update.*knowledge:<claimId>@r<answerRevision>/);
  assert.match(text, /Decide is a decision inbox[\s\S]*decision_add[\s\S]*decision_resolve[\s\S]*decision_update/);
  assert.match(text, /Otherwise, keep working\. Either way, the answer arrives as a new message\./);
  tools({ ...caller, runId: "next" });
  assert.equal(setup().options.promptGuidance, text);
});

test("Knowledge corrections search for an active claim and create once if an earlier save was skipped", () => {
  const { promptGuidance } = setup().options;
  assert.match(promptGuidance, /active claim by reported ref, else knowledge_grep by D-ID/);
  assert.match(promptGuidance, /If no active claim exists, knowledge_create_claim once/);
  assert.match(promptGuidance, /If found, knowledge_correct changes \(full replacement\); never duplicate/);
});

test("direct tools preserve admitted identity, scoped inline results and change events", async () => {
  const { tools, decisions, events, descriptors } = setup();
  assert.deepEqual(descriptors[0], {
    id: "decision-card", version: 1, surface: "inline", label: "Decision", requiredScopes: ["operator.admin"],
  });
  assert.deepEqual(descriptors[1], {
    id: "decision-receipt", version: 1, surface: "inline", label: "Decision receipt", requiredScopes: ["operator.admin"],
  });
  const [add, resolve, update] = tools({ ...caller, runId: "run" });
  const result = await add.execute(source.toolCallId, question);
  const summary = "D-1 · blocking: true · deduped: false. End your turn. The answer arrives as a new message.";
  assert.deepEqual(result.details, { pluginInlineView: {
    pluginId: "decide", viewId: "decision-card", version: 1, payload: { id: "D-1" }, summary,
  } });
  assert.deepEqual(result.content, [{ type: "text", text: summary }]);
  assert.ok(Check(add.outputSchema!, result.details));
  assert.deepEqual((await decisions.get("D-1"))?.source, { ...source, runId: "run" });
  const id = "D-1";
  const settled = await resolve.execute("settle", { id, summary: "Here" });
  assert.deepEqual(settled.details, { id, status: "answered" });
  assert.deepEqual(settled.content, [{ type: "text", text: JSON.stringify(settled.details) }]);
  await update.execute("report", { id, effects: [{ text: "Done" }] });
  assert.equal((await decisions.get(id))?.effects[0].text, "Done");
  assert.deepEqual(events, ["changed", "changed", "changed"]);
});

test("direct tools require the admitted caller and tool-call ID", async () => {
  const { tools } = setup();
  for (const key of ["agentId", "sessionKey", "sessionId"]) {
    const [add, resolve, update] = tools({ ...caller, [key]: undefined });
    await assert.rejects(add.execute("add", question), /current turn/);
    await assert.rejects(resolve.execute("resolve", { id: "D-1", summary: "Yes" }), /current turn/);
    await assert.rejects(update.execute("update", { id: "D-1", context: "New" }), /current turn/);
  }
  await assert.rejects(tools()[0].execute("", question), /toolCallId/);
});

test("direct tools reject invalid fields before invoking domain handlers", async () => {
  const { tools, decisions } = setup();
  const [add, resolve, update] = tools();
  await assert.rejects(add.execute("add", { ...question, options: [] }), /decision_add.*options.*2/);
  await assert.rejects(add.execute("add", input), /decision_add.*source.*unexpected field/);
  await assert.rejects(resolve.execute("resolve", { id: "D-1" }), /decision_resolve.*summary/);
  await assert.rejects(update.execute("update", { id: "D-1", effects: [{ text: "" }] }), /decision_update.*effects\/0\/text/);
  assert.deepEqual(await decisions.list(), []);
});

test("nested Tool Search results preserve child identity, dedupe and effective blocking", async () => {
  const { tools, decisions } = setup();
  const [add] = tools();
  const toolCallId = "tool_call:outer:decision_add:1";
  for (const deduped of [false, true]) {
    const result = await add.execute(toolCallId, { ...question, blocking: false });
    const summary = `D-1 · blocking: false · deduped: ${deduped}. Keep working. The answer arrives as a new message.`;
    assert.deepEqual(result.content, [{ type: "text", text: summary }]);
    assert.ok(Check(add.outputSchema!, {
      ...result.details as object,
      pluginInlineViewInvocation: { pluginId: "decide", toolName: "decision_add", toolCallId },
    }));
  }
  assert.equal((await decisions.get("D-1"))?.source.toolCallId, toolCallId);
  for (let i = 2; i <= 4; i++) await add.execute(`tool_call:outer:decision_add:${i}`, question);
  const capped = await add.execute("tool_call:outer:decision_add:5", question);
  assert.match(JSON.stringify(capped.content), /D-5 · blocking: false · deduped: false.*blocking limit.*Keep working.*new message/);
});
