import assert from "node:assert/strict";
import test from "node:test";
import type { OpenClawPluginApi, OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import plugin from "../src/index.js";
import { caller, fixture, input } from "./core-fixtures.js";

const { source, ...question } = input;
const names = ["decision_add", "decision_resolve", "decision_update"];

function setup() {
  const { store, decisions } = fixture();
  const events: string[] = [];
  const registrations: { factory: OpenClawPluginToolFactory; options: { names: string[]; promptGuidance: string } }[] = [];
  const hooks: string[] = [];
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
    session: { controls: { registerSessionAction() {} } },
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
  return { options, tools, hooks, decisions, events };
}

test("one named factory supplies stable system guidance; only the open-decisions prompt hook remains", () => {
  const { options, hooks, tools } = setup();
  assert.deepEqual(options.names, names);
  assert.deepEqual(getToolPluginMetadata(plugin)?.tools.map((t) => t.name), names);
  assert.equal(hooks.filter((name) => name === "before_prompt_build").length, 1);
  const text = options.promptGuidance;
  assert.ok(text.split(/\s+/).length < 170);
  assert.match(text, /Decide is a decision inbox[\s\S]*decision_add[\s\S]*decision_resolve[\s\S]*decision_update/);
  assert.match(text, /Otherwise, keep working\. Either way, the answer arrives as a new message\./);
  tools({ ...caller, runId: "next" });
  assert.equal(setup().options.promptGuidance, text);
});

test("direct tools preserve admitted identity, JSON results and change events", async () => {
  const { tools, decisions, events } = setup();
  const [add, resolve, update] = tools({ ...caller, runId: "run" });
  const result = await add.execute(source.toolCallId, question);
  assert.deepEqual(result.details, { id: "D-1", blocking: true, deduped: false });
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.details) }]);
  assert.deepEqual((await decisions.get("D-1"))?.source, { ...source, runId: "run" });
  const id = "D-1";
  await resolve.execute("settle", { id, summary: "Here" });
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
