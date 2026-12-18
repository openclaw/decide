import type { Decision } from "./types.js";

export type KeyedStore<T> = {
  lookup(key: string): Promise<T | undefined>;
  entries(): Promise<Array<{ value: T }>>;
  observe(key: string): Promise<{ value: T | undefined; comparison: string }>;
  compareAndApply(
    key: string,
    comparison: string,
    intent: { operation: "update"; action: "set"; value: T },
  ): Promise<{ status: "applied" | "unchanged" | "conflict" }>;
};

export type Catalog = { lastId: number; byCall: Record<string, string> };
export type DecisionStore = { decisions: KeyedStore<Decision>; catalog: KeyedStore<Catalog> };
