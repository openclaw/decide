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

/** A late receipt cannot settle a replacement answer or a different attempt. */
export async function transitionBatch(
  decisions: DecisionsApi,
  batch: Decision[],
  update: (delivery: Delivery) => Delivery,
): Promise<void> {
  for (const original of batch) {
    const current = await decisions.get(original.id);
    if (!current || current.delivery.batchId !== original.delivery.batchId ||
        current.answer?.revision !== original.answer?.revision || current.delivery.state === "undeliverable" ||
        (original.delivery.state === "in-prompt" && current.delivery.state !== "in-prompt")) continue;
    try {
      await decisions.setDelivery(current.id, current.revision, update(current.delivery));
    } catch (error) {
      if (!(error instanceof DecisionConflictError)) throw error;
      const latest = await decisions.get(current.id);
      if (latest && latest.delivery.batchId === current.delivery.batchId && latest.delivery.state === current.delivery.state) {
        await decisions.setDelivery(latest.id, latest.revision, update(latest.delivery));
      }
    }
  }
}
