import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";
import { updateDelivery } from "./delivery-batch.js";
import type { Decision, PromptClaim } from "./types.js";

/** Only pre-event versions persisted claims. A live run can still finish during handover. */
export function liveClaim(api: OpenClawPluginApi, claim: PromptClaim) {
  return api.runContext.getRunContext({ runId: claim.runId, namespace: "decide-prompt" }) === claim.batchId;
}

export async function settleClaims(decisions: DecisionsApi, batch: Decision[], success: boolean) {
  for (const { id, promptClaim } of batch) {
    if (!promptClaim) continue;
    await updateDelivery(decisions, id, (row) => {
      if (row.promptClaim?.batchId !== promptClaim.batchId || row.promptClaim.runId !== promptClaim.runId) return;
      const { delivery } = row;
      if (row.answer?.revision !== promptClaim.answerRevision) return delivery;
      if (delivery.channel === "new-session") return success ? { ...delivery, sourceNotified: true } : delivery;
      if (delivery.state !== "in-prompt") return delivery;
      return { ...delivery, state: success ? "sent" : "uncertain", channel: "prompt", at: Date.now() };
    }, true);
  }
}
