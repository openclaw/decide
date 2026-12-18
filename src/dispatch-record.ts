import { createHash } from "node:crypto";
import { dispatchDelivery } from "./delivery-batch.js";
import type { DecisionStore } from "./store.js";
import type { Decision } from "./types.js";

/** Each outstanding batch retains its own frozen payload until settlement. */
export type DispatchRecord = {
  batchId: string;
  idempotencyKey: string;
  members: { id: string; answerRevision: number }[];
  text: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  channel: "event" | "new-session";
};

function slot(row: Decision) {
  const index = dispatchDelivery(row).journalSlot ?? 0;
  const key = createHash("sha256").update(row.source.sessionKey).digest("hex");
  return index ? `${key}:${index}` : key;
}

export function dispatchJournal(store: DecisionStore) {
  async function read(row: Decision) {
    const record = await store.dispatches.lookup(slot(row));
    return record?.batchId === dispatchDelivery(row).batchId ? record : undefined;
  }

  // The write is the admission boundary. A change (even change + undo) during
  // target capture must invalidate every member, not just the one edited.
  async function admit(rows: Decision[], record: DispatchRecord) {
    const key = slot(rows[0]);
    const previous = await store.dispatches.observe(key);
    if (previous.value?.batchId === record.batchId) throw new Error("Dispatch already admitted");
    const conditions = [];
    for (const row of rows) {
      const current = await store.decisions.observe(row.id);
      if (current.value?.revision !== row.revision) return false;
      conditions.push({ namespace: "decisions", key: row.id, comparison: current.comparison });
    }
    const result = await store.dispatches.compareAndApply(key, previous.comparison,
      { operation: "update", action: "set", value: record }, { conditions });
    return result.status === "applied";
  }
  return { read, admit };
}
