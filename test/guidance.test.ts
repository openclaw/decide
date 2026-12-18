import assert from "node:assert/strict";
import test from "node:test";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { registerGuidance } from "../src/guidance.js";
import { caller } from "./core-fixtures.js";

function setup() {
  type Hook = (event: object, ctx: object) => { prependContext: string } | undefined;
  let build!: Hook;
  registerGuidance({
    on(name: string, handler: Hook, options: unknown) {
      assert.equal(name, "before_prompt_build");
      assert.deepEqual(options, { requiresToolAuthority: "after-prefilter" });
      build = handler;
    },
  } as unknown as OpenClawPluginApi);
  return build;
}

test("authorized Decide guidance is identical across turns and tool routes", () => {
  const build = setup();
  const turns = ["direct", "dispatch", { callableName: "tools.decision_add" }].map((route, i) =>
    build({ prompt: `question ${i}` }, {
      ...caller,
      runId: `run-${i}`,
      sessionKey: `agent:main:${i}`,
      toolAuthority: {
        routeForPluginTool(plugin: string, tool: string) {
          assert.deepEqual([plugin, tool], ["decide", "decision_add"]);
          return route;
        },
      },
    })?.prependContext,
  );
  const text = turns[0];
  assert.ok(text && text.split(/\s+/).length < 170);
  assert.match(text, /decision_add[\s\S]*decision_resolve[\s\S]*decision_update/);
  assert.deepEqual(turns, [text, text, text]);
});

test("guidance skips unverified routes, previews and turns without a usable session", () => {
  const build = setup();
  const toolAuthority = { routeForPluginTool: () => "direct" };
  for (const patch of [
    {},
    { toolAuthority: { allows: () => true } },
    { toolAuthority: { routeForPluginTool: () => undefined } },
    { toolAuthority, hookInvocation: { cacheOnly: true } },
    { toolAuthority, hookInvocation: { signal: AbortSignal.abort() } },
    { toolAuthority, sessionId: undefined },
  ]) {
    assert.equal(build({}, { ...caller, ...patch }), undefined);
  }
});
