import type { DecisionStore, KeyedStore } from "./store.js";
import { DECISION_STORE_CAPACITY } from "./types.js";

function memoryNamespace<T>(capacity: number): KeyedStore<T> {
  const rows = new Map<string, { value: T; comparison: string }>();
  let version = 0;
  return {
    async lookup(key) {
      return structuredClone(rows.get(key)?.value);
    },
    async entries() {
      return Array.from(rows.values(), ({ value }) => ({ value: structuredClone(value) }));
    },
    async observe(key) {
      const row = rows.get(key);
      return { value: structuredClone(row?.value), comparison: row?.comparison ?? "absent" };
    },
    async compareAndApply(key, comparison, { value }) {
      const row = rows.get(key);
      if ((row?.comparison ?? "absent") !== comparison) return { status: "conflict" };
      if (!row && rows.size >= capacity) {
        throw Object.assign(new Error("Namespace full"), { code: "PLUGIN_STATE_LIMIT_EXCEEDED" });
      }
      rows.set(key, { value: structuredClone(value), comparison: String(++version) });
      return { status: "applied" };
    },
  };
}

export function createMemoryStore(capacity = DECISION_STORE_CAPACITY): DecisionStore {
  return { decisions: memoryNamespace(capacity), catalog: memoryNamespace(1) };
}
