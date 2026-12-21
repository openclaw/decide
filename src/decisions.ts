import { createHash, randomUUID } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  DecisionConflictError,
  DecisionNotFoundError,
  DecisionStoreFullError,
  type DecisionChange,
  type DecisionsApi,
} from "./decisions-api.js";
import { dispatchJournal } from "./dispatch-record.js";
import * as lifecycle from "./lifecycle.js";
import { runtimeStore, type DecisionStore, type KeyedStore } from "./store.js";
import {
  DECISION_STORE_CAPACITY,
  type CreateDecisionInput,
  type Decision,
  type DecisionSource,
} from "./types.js";

function callScope({ agentId, sessionKey, sessionId, toolCallId }: DecisionSource) {
  return JSON.stringify([agentId, sessionKey, sessionId, toolCallId]);
}

export function createDecisions(api: OpenClawPluginApi): DecisionsApi {
  return createDecisionsWithStore(runtimeStore(api), {
    onError: (error) => api.logger.error(String(error)),
  });
}

async function write<T>(
  store: KeyedStore<T>,
  key: string,
  comparison: string,
  value: T,
  id: string,
) {
  const result = await store.compareAndApply(key, comparison, {
    operation: "update",
    action: "set",
    value,
  });
  if (result.status !== "applied") throw new DecisionConflictError(id);
}

export function createDecisionsWithStore(
  store: DecisionStore,
  {
    now = Date.now,
    onError = console.error,
  }: { now?: () => number; onError?: (error: unknown) => void } = {},
): DecisionsApi {
  const dispatches = dispatchJournal(store);
  const listeners = new Set<(change: DecisionChange) => void>();
  function notify(change: DecisionChange) {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        onError(error);
      }
    }
  }

  const list: DecisionsApi["list"] = async (filter = {}) => {
    const entries = await store.decisions.entries();
    return entries
      .map(({ value }) => value)
      .filter(
        (d) =>
          (!filter.status || filter.status.includes(d.status)) &&
          (filter.sessionKey === undefined || filter.sessionKey === d.source.sessionKey),
      );
  };

  async function persist(next: Decision, comparison: string, previous?: Decision) {
    // Host state validates every property, including optional SDK fields set to undefined.
    const decision: Decision = JSON.parse(JSON.stringify(next));
    await write(store.decisions, decision.id, comparison, decision, decision.id);
    notify(previous ? { decision, previous } : { decision });
    return decision;
  }

  async function create(input: CreateDecisionInput) {
    const { value: catalog, comparison } = await store.catalog.observe("ids");
    const scope = callScope(input.source);
    const hash = createHash("sha256").update(scope).digest("hex");
    const reserved = catalog?.byCall[hash];
    const lastId = (catalog?.lastId ?? 0) + 1;
    const id = reserved ?? `D-${lastId}`;
    const row = await store.decisions.observe(id);
    if (row.value) {
      if (callScope(row.value.source) !== scope) throw new DecisionConflictError(id);
      return { decision: row.value, deduped: true };
    }
    const all = await list();
    if (all.length >= DECISION_STORE_CAPACITY) throw new DecisionStoreFullError();
    const decision = lifecycle.newDecision(id, input, all, now());
    // The counter and call reservation share a CAS. A restart before insertion resumes the same ID.
    if (!reserved) {
      await write(
        store.catalog,
        "ids",
        comparison,
        {
          lastId,
          byCall: { ...catalog?.byCall, [hash]: id },
        },
        id,
      );
    }
    try {
      return { decision: await persist(decision, row.comparison), deduped: false };
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "PLUGIN_STATE_LIMIT_EXCEEDED"
      ) {
        throw new DecisionStoreFullError();
      }
      throw error;
    }
  }

  async function mutate(
    id: string,
    transition: (d: Decision) => Decision,
    expectedRevision?: number,
  ): Promise<Decision>;
  async function mutate(
    id: string,
    transition: (d: Decision) => Decision | undefined,
  ): Promise<Decision | undefined>;
  async function mutate(
    id: string,
    transition: (d: Decision) => Decision | undefined,
    expectedRevision?: number,
  ) {
    const { value: previous, comparison } = await store.decisions.observe(id);
    if (!previous) throw new DecisionNotFoundError(id);
    if (expectedRevision !== undefined && expectedRevision !== previous.revision) {
      throw new DecisionConflictError(id);
    }
    const decision = transition(previous);
    if (!decision) return;
    return persist({ ...decision, revision: previous.revision + 1 }, comparison, previous);
  }

  async function commit(id: string, opId: string) {
    const current = await store.decisions.lookup(id);
    const admitted = current?.delivery.preparing && !!(await dispatches.read(current));
    return mutate(id, (d) => lifecycle.commit(d, opId, now(), admitted));
  }

  // Serialize allocations so the blocking cap includes all preceding inserts.
  let creating = Promise.resolve();
  return {
    create(input) {
      const result = creating.then(() => create(input));
      creating = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    get: (id) => store.decisions.lookup(id),
    list,
    answer: (id, revision, input, person) =>
      mutate(id, (d) => lifecycle.answer(d, input, randomUUID(), now(), person), revision),
    undo: (id, opId) => mutate(id, (d) => lifecycle.undo(d, opId, now())),
    dispatches,
    commit,
    async commitOverdue(at = now()) {
      const committed: Decision[] = [];
      for (const { id, pending } of await list({ status: ["pending"] })) {
        if (!pending || pending.commitAt > at) continue;
        try {
          committed.push(await commit(id, pending.opId));
        } catch (error) {
          if (!(error instanceof DecisionConflictError)) throw error;
        }
      }
      return committed;
    },
    agentResolve: (id, caller, summary) =>
      mutate(id, (d) => lifecycle.agentResolve(d, caller, summary, now())),
    agentUpdate: (id, caller, patch) =>
      mutate(id, (d) => lifecycle.agentUpdate(d, caller, patch, now())),
    async retireSession(sessionKey, sessionId, reason) {
      const retired: Decision[] = [];
      for (const d of await list({ sessionKey })) {
        if (d.source.sessionId !== sessionId || !lifecycle.needsRetirement(d)) continue;
        const next = await mutate(d.id, (current) => lifecycle.retire(current, reason, now()));
        if (next) retired.push(next);
      }
      for (const record of await dispatches.list(sessionKey)) {
        if (record.pendingSource?.sessionId === sessionId) await dispatches.finish(record);
      }
      return retired;
    },
    setDelivery: (id, revision, delivery, claim) =>
      mutate(id, (d) => lifecycle.setDelivery(d, delivery, claim), revision),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
