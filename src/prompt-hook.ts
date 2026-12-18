import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import { commitOrder, committed, needsEvent, startsSession, transitionBatch } from "./delivery-batch.js";
import type { DeliveryEngine } from "./delivery.js";
import { formatAnswers, formatOpen, formatStarted } from "./format.js";
import type { Decision } from "./types.js";

async function claimStarted(decisions: DecisionsApi, rows: Decision[]): Promise<Decision[]> {
  const started = rows.filter((d) => committed(d) && startsSession(d) && d.delivery.channel === "new-session" &&
    d.delivery.state === "sent" && !d.delivery.awaitingSettlement && !d.delivery.sourceNotified);
  const claimed: Decision[] = [];
  for (const row of started.sort(commitOrder)) {
    try {
      claimed.push(await decisions.setDelivery(row.id, row.revision, { ...row.delivery, sourceNotified: true }));
    } catch (error) {
      if (!(error instanceof DecisionConflictError)) throw error;
    }
  }
  return claimed;
}

async function claimPrompt(decisions: DecisionsApi, rows: Decision[], runId: string) {
  const existing = rows.filter((d) => d.delivery.state === "in-prompt" && d.delivery.runId === runId);
  if (existing.length) return existing.sort(commitOrder);
  const queued = rows.filter((d) => committed(d) && !startsSession(d) &&
    (d.delivery.state === "queued" || d.delivery.state === "uncertain") && d.delivery.channel !== "event");
  if (!queued.length || queued.some(needsEvent)) return [];
  const batchId = crypto.randomUUID();
  const claimed: Decision[] = [];
  try {
    for (const row of queued.sort(commitOrder)) {
      try {
        claimed.push(await decisions.setDelivery(row.id, row.revision, {
          state: "in-prompt", channel: "prompt", answerRevision: row.answer!.revision, batchId, runId,
        }));
      } catch (error) {
        if (!(error instanceof DecisionConflictError)) throw error;
      }
    }
    return claimed;
  } catch (error) {
    await transitionBatch(decisions, claimed, (delivery) => ({ ...delivery, state: "uncertain" }));
    throw error;
  }
}

export function registerPromptHook(
  api: OpenClawPluginApi,
  { decisions, delivery }: { decisions: DecisionsApi; delivery: DeliveryEngine },
): void {
  api.on("before_prompt_build", async (_event, context) => {
    const { agentId, sessionKey, sessionId, runId } = context;
    if (!sessionKey || !sessionId || context.hookInvocation?.cacheOnly) return;
    const rows = (await decisions.list({ sessionKey })).filter((d) =>
      d.source.sessionId === sessionId && (!agentId || d.source.agentId === agentId));
    const open = rows.filter((d) => d.status === "open");
    if (rows.some((d) => d.delivery.state === "queued" && (needsEvent(d) || startsSession(d)))) {
      delivery.kick(sessionKey);
    }
    const answers = runId ? await claimPrompt(decisions, rows, runId) : [];
    const started = runId ? await claimStarted(decisions, rows) : [];
    const parts = [];
    if (open.length) parts.push(formatOpen(open));
    if (answers.length) parts.push(formatAnswers(answers));
    if (started.length) parts.push(formatStarted(started));
    if (parts.length) return { prependContext: parts.join("\n\n") };
  });

  api.agent.events.registerAgentEventSubscription({
    id: "decide-prompt-settlement",
    streams: ["lifecycle"], phases: ["end", "error"], payload: "metadata",
    async handle({ runId, sessionKey, data }) {
      if (!runId || (data.phase !== "end" && data.phase !== "error")) return;
      const batch = (await decisions.list({ sessionKey })).filter((d) =>
        d.delivery.state === "in-prompt" && d.delivery.runId === runId);
      await transitionBatch(decisions, batch, (delivery) => ({
        ...delivery, state: data.phase === "end" ? "sent" : "uncertain", at: Date.now(),
      }));
    },
  });

  api.on("session_end", async (event, context) => {
    const key = event.sessionKey ?? context.sessionKey;
    if (key && (event.reason === "deleted" || event.reason === "reset" || event.reason === "new")) {
      delivery.cancelSession(key, event.sessionId);
      await decisions.retireSession(key, event.sessionId, "The source session was reset or deleted.");
    }
  });
}
