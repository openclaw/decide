import { createHash } from "node:crypto";
import { dispatchDelivery } from "./delivery-batch.js";
import type { DecisionStore } from "./store.js";
import { DECISION_STORE_CAPACITY, type Decision, type DecisionSource } from "./types.js";

/** Each outstanding batch retains its own frozen payload until settlement. */
export type DispatchRecord = {
  batchId: string;
  admissionSequence: number;
  journalSlot: number;
  /** Present from durable admission until terminal settlement, independent of row revisions. */
  pendingSource?: DecisionSource;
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

function slot(sessionKey: string, index = 0) {
  const key = prefix(sessionKey);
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
    const record = await store.dispatches.lookup(slot(row.source.sessionKey, dispatchDelivery(row).journalSlot));
    return record?.batchId === dispatchDelivery(row).batchId ? record : undefined;
  }

  // A single durable high-water mark orders every source without retaining
  // counters for retired sessions. Only allocation is serialized, never delivery.
  let allocating = Promise.resolve();
  function advance(floor?: number) {
    const work = allocating.then(async () => {
      const { value = 0, comparison } = await store.sequence.observe("admission");
      if (floor !== undefined && value >= floor) return value;
      const next = floor ?? value + 1;
      const result = await store.sequence.compareAndApply("admission", comparison,
        { operation: "update", action: "set", value: next });
      if (result.status !== "applied") throw new Error("Dispatch sequence changed during allocation");
      return next;
    });
    allocating = work.then(() => {}, () => {});
    return work;
  }

  // A delayed completion or startup sweep cannot delete a newer occupant.
  async function release(key: string, batchId: string) {
    const current = await store.dispatches.observe(key);
    if (current.value?.batchId !== batchId) return;
    const result = await store.dispatches.compareAndApply(key, current.comparison,
      { operation: "delete", action: "delete" });
    if (result.status === "conflict") throw new Error("Dispatch changed during settlement");
  }

  async function recover() {
    const entries = await store.dispatches.entries();
    const high = entries.reduce((max, { value }) => Math.max(max, value.admissionSequence ?? 0), 0);
    // Persist the old high-water mark before reclaiming any retained terminal slots.
    if (high) await advance(high);
    const keys = new Set<string>();
    for (const { key, value } of entries) {
      if (value.pendingSource) keys.add(value.pendingSource.sessionKey);
      else if (value.journalSlot !== undefined) await release(key, value.batchId);
    }
    return keys;
  }

  async function finish(record: DispatchRecord) {
    if (!record.pendingSource) return;
    await release(slot(record.pendingSource.sessionKey, record.journalSlot), record.batchId);
  }

  // The write is the admission boundary. A change (even change + undo) during
  // target capture must invalidate every member, not just the one edited.
  async function admit(rows: Decision[], record: DispatchRecord) {
    const key = slot(rows[0].source.sessionKey, record.journalSlot);
    const previous = await store.dispatches.observe(key);
    if (previous.value?.pendingSource) throw new Error("Dispatch slot still in use");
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
  return { list, read, admit, finish, recover, nextSequence: () => advance() };
}
