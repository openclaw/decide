import { isAgentLifecycleYieldedWaiting, resolveAgentRunLifecycleTerminalFacts } from "openclaw/plugin-sdk/agent-lifecycle";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";
import { formatOpen } from "./format.js";
import type { DeliveryEngine } from "./delivery.js";
import { settleClaims } from "./prompt-claims.js";

export function registerPromptHook(
  api: OpenClawPluginApi,
  { decisions, delivery }: { decisions: DecisionsApi; delivery: DeliveryEngine },
): void {
  // Join outstanding hooks on disposal and serialize retirement with legacy settlement.
  const active = new Map<string, Promise<unknown>>();
  api.lifecycle?.onDispose?.(async () => { await Promise.allSettled(active.values()); });
  async function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const job = (active.get(key) ?? Promise.resolve()).then(work, work);
    active.set(key, job);
    try {
      return await job;
    } finally {
      if (active.get(key) === job) active.delete(key);
    }
  }

  api.on("before_prompt_build", async (_event, context) => {
    const { agentId, sessionKey, sessionId, hookInvocation } = context;
    if (!sessionKey || !sessionId || hookInvocation?.cacheOnly) return;
    return serialize(sessionKey, async () => {
      hookInvocation?.assertActive();
      const open = (await decisions.list({ sessionKey, status: ["open"] })).filter((d) =>
        d.source.sessionId === sessionId && (!agentId || d.source.agentId === agentId));
      hookInvocation?.assertActive();
      if (open.length) return { prependContext: formatOpen(open) };
    });
  });

  api.agent.events.registerAgentEventSubscription({
    id: "decide-prompt-settlement",
    streams: ["lifecycle"], phases: ["end", "error"], payload: "metadata",
    async handle({ runId, sessionKey, sessionId, agentId, data }) {
      const phase = data.phase;
      if (!runId || !sessionKey || data.executionSettled !== true || (phase !== "end" && phase !== "error") ||
          isAgentLifecycleYieldedWaiting(data)) return;
      const outcome = resolveAgentRunLifecycleTerminalFacts({ phase, data });
      await serialize(sessionKey, async () => {
        const batch = (await decisions.list({ sessionKey })).filter((d) =>
          d.promptClaim?.runId === runId && (!sessionId || d.source.sessionId === sessionId) &&
          (!agentId || d.source.agentId === agentId));
        await settleClaims(decisions, batch, outcome.reason === "completed");
      });
    },
  });

  api.on("session_end", async (event, context) => {
    const key = event.sessionKey ?? context.sessionKey;
    const successor = (event.nextSessionId && event.nextSessionId !== event.sessionId) ||
      (event.nextSessionKey && event.nextSessionKey !== key);
    if (key && (successor || ["deleted", "reset", "new", "idle", "daily"].includes(event.reason ?? ""))) {
      delivery.cancelSession(key, event.sessionId);
      await serialize(key, () => decisions.retireSession(key, event.sessionId, "The source session ended or was replaced."));
    }
  });
}
