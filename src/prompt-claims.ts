import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import { commitOrder, committed, needsEvent, startsSession, updateDelivery } from "./delivery-batch.js";
import { formatAnswers, formatOpen, formatStarted } from "./format.js";
import type { Decision, Delivery, PromptClaim } from "./types.js";

const NAMESPACE = "decide-prompt";
// Match the host's default and maximum run timeouts, including timeoutSeconds: 0.
const DEFAULT_TIMEOUT_SECONDS = 48 * 60 * 60;
const MAX_TIMEOUT_MS = 2_147_000_000;

function render(open: Decision[], answers: Decision[], notices: Decision[]) {
  const parts = [];
  if (open.length) parts.push(formatOpen(open));
  if (answers.length) parts.push(formatAnswers(answers));
  if (notices.length) parts.push(formatStarted(notices));
  return parts.join("\n\n");
}

function release(delivery: Delivery, success: boolean): Delivery {
  if (delivery.channel === "new-session") return success ? { ...delivery, sourceNotified: true } : delivery;
  return { ...delivery, state: success ? "sent" : "uncertain", at: Date.now() };
}

export async function settleClaims(decisions: DecisionsApi, batch: Decision[], success: boolean) {
  for (const { id, promptClaim } of batch) {
    if (!promptClaim) continue;
    await updateDelivery(decisions, id, (row) => {
      if (row.promptClaim?.batchId !== promptClaim.batchId || row.promptClaim.runId !== promptClaim.runId) return;
      // A correction can already be queued while the model processes the original prompt.
      if (row.answer?.revision !== promptClaim.answerRevision) return row.delivery;
      return release(row.delivery, success);
    }, true);
  }
}

export function expired(api: OpenClawPluginApi, claim: PromptClaim, now: number) {
  if (claim.expiresAt > now) return false;
  // Host run context is positive liveness evidence only: it may disappear on a fallback attempt.
  return api.runContext.getRunContext({ runId: claim.runId, namespace: NAMESPACE }) !== claim.batchId;
}

export async function buildPrompt(
  api: OpenClawPluginApi, decisions: DecisionsApi, rows: Decision[], runId: string | undefined,
  assertActive: () => void,
) {
  const open = rows.filter((d) => d.status === "open");
  if (!runId) return { context: render(open, [], []) };
  const existing = rows.find((d) => d.promptClaim?.runId === runId && d.promptClaim.context);
  if (existing) return { context: existing.promptClaim!.context };

  const ordered = rows.filter((d) => committed(d) && !d.promptClaim).sort(commitOrder);
  const passive = ordered.filter((d) => !startsSession(d) && d.delivery.channel !== "event" &&
    (d.delivery.state === "queued" || (d.delivery.state === "uncertain" && d.delivery.channel === "prompt")));
  const answers = passive.some(needsEvent) ? [] : passive;
  const notices = ordered.filter((d) => d.delivery.channel === "new-session" && d.delivery.state === "sent" &&
    !d.delivery.awaitingSettlement && !d.delivery.sourceNotified && !d.delivery.sourceRetired);
  const candidates = [...answers, ...notices];
  const context = render(open, answers, notices);
  if (!candidates.length) return { context };

  const batchId = crypto.randomUUID();
  const seconds = api.config.agents?.defaults?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const expiresAt = Date.now() + (seconds === 0 ? MAX_TIMEOUT_MS : Math.min(MAX_TIMEOUT_MS, seconds * 1000));
  const claimed: Decision[] = [];
  try {
    for (const row of candidates) {
      assertActive();
      const promptClaim = { runId, batchId, expiresAt, answerRevision: row.answer!.revision,
        ...(row === candidates.at(-1) ? { context } : {}) };
      const delivery: Delivery = row.delivery.channel === "new-session"
        ? row.delivery
        : { state: "in-prompt", channel: "prompt", answerRevision: row.answer!.revision, batchId, runId };
      claimed.push(await decisions.setDelivery(row.id, row.revision, delivery, promptClaim));
      assertActive();
    }
    api.runContext.setRunContext({ runId, namespace: NAMESPACE, value: batchId });
    assertActive();
    return { context, claimed };
  } catch (error) {
    await settleClaims(decisions, claimed, false);
    if (error instanceof DecisionConflictError) return { context: render(open, [], []) };
    throw error;
  }
}
