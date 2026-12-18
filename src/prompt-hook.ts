import { isAgentLifecycleYieldedWaiting, resolveAgentRunLifecycleTerminalFacts } from "openclaw/plugin-sdk/agent-lifecycle";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";
import { needsEvent, startsSession } from "./delivery-batch.js";
import type { DeliveryEngine } from "./delivery.js";
import { buildPrompt, settleClaims } from "./prompt-claims.js";

export function registerPromptHook(
  api: OpenClawPluginApi,
  { decisions, delivery }: { decisions: DecisionsApi; delivery: DeliveryEngine },
): void {
  // A fallback build and its terminal publication may arrive while the first claim is being persisted.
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
    const { agentId, sessionKey, sessionId, runId, hookInvocation } = context;
    if (!sessionKey || !sessionId || hookInvocation?.cacheOnly) return;
    const assertActive = () => hookInvocation?.assertActive();
    return serialize(sessionKey, async () => {
      assertActive();
      const rows = (await decisions.list({ sessionKey })).filter((d) =>
        d.source.sessionId === sessionId && (!agentId || d.source.agentId === agentId));
      assertActive();
      if (rows.some((d) => d.delivery.state === "queued" && (needsEvent(d) || startsSession(d)))) {
        delivery.kick(sessionKey);
      }
      const result = await buildPrompt(api, decisions, rows, runId, assertActive);
      try {
        assertActive();
      } catch (error) {
        if (result.claimed) await settleClaims(decisions, result.claimed, false);
        throw error;
      }
      if (result.context) return { prependContext: result.context };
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
