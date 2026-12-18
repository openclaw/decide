import type { DispatchRecord } from "./dispatch-record.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { DECISION_STORE_CAPACITY, type Decision } from "./types.js";

export type KeyedStore<T> = {
  lookup(key: string): Promise<T | undefined>;
  entries(): Promise<Array<{ value: T }>>;
  entriesInKeyRange(range: {
    keyStartInclusive: string; keyEndExclusive: string; limit: number;
  }): Promise<Array<{ value: T }>>;
  observe(key: string): Promise<{ value: T | undefined; comparison: string }>;
  compareAndApply(
    key: string,
    comparison: string,
    intent: { operation: "update"; action: "set"; value: T },
    options?: { conditions: { namespace: string; key: string; comparison: string }[] },
  ): Promise<{ status: "applied" | "unchanged" | "conflict" }>;
};

export type Catalog = { lastId: number; byCall: Record<string, string> };
export type DecisionStore = { decisions: KeyedStore<Decision>; catalog: KeyedStore<Catalog>; dispatches: KeyedStore<DispatchRecord> };

export function runtimeStore(api: OpenClawPluginApi): DecisionStore {
  let opened: Omit<DecisionStore, "dispatches"> | undefined;
  let dispatches: DecisionStore["dispatches"] | undefined;
  function open() {
    if (api.registrationMode !== "full" && api.registrationMode !== "tool-discovery") {
      throw new Error("Decide requires runtime registration");
    }
    return (opened ??= {
      decisions: api.runtime.state.openKeyedStoreV2<Decision>({
        namespace: "decisions",
        maxEntries: DECISION_STORE_CAPACITY,
        overflowPolicy: "reject-new",
      }),
      catalog: api.runtime.state.openKeyedStoreV2<Catalog>({
        namespace: "decision-index",
        maxEntries: 1,
        overflowPolicy: "reject-new",
      }),
    });
  }
  return {
    get decisions() {
      return open().decisions;
    },
    get dispatches() {
      open();
      return (dispatches ??= api.runtime.state.openKeyedStoreV2<DispatchRecord>({
        namespace: "decision-dispatches",
        maxEntries: DECISION_STORE_CAPACITY,
        overflowPolicy: "reject-new",
      }));
    },
    get catalog() {
      return open().catalog;
    },
  };
}
