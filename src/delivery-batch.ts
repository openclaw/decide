import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import type { Decision, Delivery } from "./types.js";

export function committed(d: Decision): d is Decision & { answer: NonNullable<Decision["answer"]> } {
  return (d.status === "answered" || d.status === "closed") && !!d.answer;
}

export function commitOrder(a: Decision, b: Decision): number {
  return (a.answer!.committedAt ?? a.answer!.at) - (b.answer!.committedAt ?? b.answer!.at) || Number(a.id.slice(2)) - Number(b.id.slice(2));
}

export function startsSession(d: Decision): boolean {
  return !isNotice(d) && d.answer?.kind === "option" && d.options.some((o) => o.id === d.answer?.optionId && o.startsSession);
}

function isNotice({ delivery }: Decision): boolean {
  return delivery.channel === "new-session" && delivery.state === "sent" && !delivery.awaitingSettlement;
}

/** Source notifications have their own receipt; keep the successful session launch intact. */
export function dispatchDelivery(row: Decision): Delivery {
  const { delivery } = row;
  if (!isNotice(row)) return delivery;
  if (delivery.sourceNotified || delivery.sourceRetired) return { state: "not-needed" };
  return delivery.sourceNotice ?? { state: "queued", answerRevision: row.answer!.revision };
}

export function withDispatchDelivery(row: Decision, next: Delivery): Delivery {
  if (!isNotice(row)) return next;
  return { ...row.delivery, sourceNotice: next, sourceNotified: next.state === "sent" };
}

/** Recheck ownership on the current row, including after an unrelated concurrent edit. */
export async function updateDelivery(
  decisions: DecisionsApi, id: string, update: (row: Decision) => Delivery | undefined,
  clearClaim = false,
) {
  async function apply() {
    const row = await decisions.get(id);
    if (!row || row.status === "withdrawn") return;
    const delivery = update(row);
    if (delivery) await decisions.setDelivery(id, row.revision, delivery, clearClaim ? null : undefined);
  }
  try {
    await apply();
  } catch (error) {
    if (!(error instanceof DecisionConflictError)) throw error;
    await apply();
  }
}

/** A late receipt cannot settle a replacement answer or a different attempt. */
export async function transitionBatch(
  decisions: DecisionsApi,
  batch: Decision[],
  update: (delivery: Delivery) => Delivery,
): Promise<void> {
  for (const original of batch) {
    await updateDelivery(decisions, original.id, (current) => {
      const delivery = dispatchDelivery(current);
      if (delivery.batchId !== dispatchDelivery(original).batchId || current.answer?.revision !== original.answer?.revision ||
          delivery.state === "undeliverable" || delivery.state === "not-needed") return;
      return withDispatchDelivery(current, update(delivery));
    });
  }
}
