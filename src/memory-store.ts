import type { DecisionStore, KeyedStore } from "./store.js";
import { DECISION_STORE_CAPACITY, type Decision } from "./types.js";

function memoryNamespace<T>(capacity: number, versionOf?: (key: string) => string) {
  const rows = new Map<string, { value: T; comparison: string }>();
  let version = 0;
  return {
    versionOf: (key: string) => rows.get(key)?.comparison ?? "absent",
    async lookup(key) {
      return structuredClone(rows.get(key)?.value);
    },
    async entries() {
      return Array.from(rows, ([key, { value }]) => ({ key, value: structuredClone(value) }));
    },
    async entriesInKeyRange({ keyStartInclusive, keyEndExclusive, limit }) {
      return [...rows.keys()].filter((key) => key >= keyStartInclusive && key < keyEndExclusive)
        .sort().slice(0, limit).map((key) => ({ value: structuredClone(rows.get(key)!.value) }));
    },
    async observe(key) {
      const row = rows.get(key);
      return { value: structuredClone(row?.value), comparison: row?.comparison ?? "absent" };
    },
    async compareAndApply(key, comparison, intent, options) {
      if (options?.conditions.some((c) => c.namespace !== "decisions" || versionOf?.(c.key) !== c.comparison)) {
        return { status: "conflict" };
      }
      const row = rows.get(key);
      if ((row?.comparison ?? "absent") !== comparison) return { status: "conflict" };
      if (intent.action === "delete") return { status: rows.delete(key) ? "applied" : "unchanged" };
      if (!row && rows.size >= capacity) {
        throw Object.assign(new Error("Namespace full"), { code: "PLUGIN_STATE_LIMIT_EXCEEDED" });
      }
      rows.set(key, { value: structuredClone(intent.value), comparison: String(++version) });
      return { status: "applied" };
    },
  } satisfies KeyedStore<T> & { versionOf(key: string): string };
}

export function createMemoryStore(capacity = DECISION_STORE_CAPACITY): DecisionStore {
  const decisions = memoryNamespace<Decision>(capacity);
  return {
    decisions, catalog: memoryNamespace(1), sequence: memoryNamespace(1),
    dispatches: memoryNamespace(capacity, decisions.versionOf),
  };
}
