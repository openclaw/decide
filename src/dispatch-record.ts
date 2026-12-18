import { createHash } from "node:crypto";
import { dispatchDelivery } from "./delivery-batch.js";
import type { DecisionStore } from "./store.js";
import { DECISION_STORE_CAPACITY, type Decision } from "./types.js";

/** Each outstanding batch retains its own frozen payload until settlement. */
export type DispatchRecord = {
  batchId: string;
  admissionSequence: number;
  idempotencyKey: string;
  members: { id: string; answerRevision: number }[];
  text: string;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  channel: "event" | "new-session";
};

function prefix(sessionKey: string) {
  return createHash("sha256").update(sessionKey).digest("hex");
}

function slot(row: Decision) {
  const index = dispatchDelivery(row).journalSlot ?? 0;
  const key = prefix(row.source.sessionKey);
  return index ? `${key}:${index}` : key;
}

export function dispatchJournal(store: DecisionStore) {
  // Slot zero is the bare hash. All other keys are the same hash followed by :N.
  async function list(sessionKey: string) {
    const key = prefix(sessionKey);
    const entries = await store.dispatches.entriesInKeyRange({
      keyStartInclusive: key, keyEndExclusive: `${key};`, limit: DECISION_STORE_CAPACITY,
    });
    return entries.map(({ value }) => value)
      .sort((a, b) => (a.admissionSequence ?? 0) - (b.admissionSequence ?? 0));
  }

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
  return { list, read, admit };
}
