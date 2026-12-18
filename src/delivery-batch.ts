import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import type { Decision, Delivery } from "./types.js";

export function committed(d: Decision): d is Decision & { answer: NonNullable<Decision["answer"]> } {
  return (d.status === "answered" || d.status === "closed") && !!d.answer;
}

export function commitOrder(a: Decision, b: Decision): number {
  return (a.answer!.committedAt ?? a.answer!.at) - (b.answer!.committedAt ?? b.answer!.at) || Number(a.id.slice(2)) - Number(b.id.slice(2));
}

export function startsSession(d: Decision): boolean {
  return d.answer?.kind === "option" && d.options.some((o) => o.id === d.answer?.optionId && o.startsSession);
}

export function needsEvent(d: Decision): boolean {
  return d.blocking || !!d.delivery.correction || d.delivery.channel === "event";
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
      if (current.delivery.batchId !== original.delivery.batchId || current.answer?.revision !== original.answer?.revision ||
          current.delivery.state === "undeliverable") return;
      return update(current.delivery);
    });
  }
}
