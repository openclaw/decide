import { DecisionConflictError, type DecisionChange, type DecisionsApi } from "../src/decisions-api.js";
import type { Decision } from "../src/types.js";

export const caller = { agentId: "main", sessionKey: "agent:main:main", sessionId: "physical" };

export function item(n: number, patch: Partial<Decision> = {}): Decision {
  return {
    id: `D-${n}`, revision: 2, source: { ...caller, toolCallId: `call-${n}` },
    title: `Question ${n}?`, context: "Details", blocking: false, urgency: "normal", createdAt: n,
    options: [{ id: "yes", label: "Proceed" }, { id: "no", label: "Stop" }],
    status: "answered", answer: { kind: "option", optionId: "yes", revision: 1, at: n, by: "person" },
    history: [], delivery: { state: "queued", answerRevision: 1 }, effects: [], ...patch,
  };
}

export function fakeDecisions(...items: Decision[]) {
  const rows = new Map(items.map((d) => [d.id, d]));
  const listeners = new Set<(change: DecisionChange) => void>();
  const changes: Decision[] = [];
  function put(decision: Decision) {
    const previous = rows.get(decision.id);
    rows.set(decision.id, decision);
    changes.push(decision);
    for (const notify of listeners) notify({ decision, previous });
    return decision;
  }
  const unused = (): never => { throw new Error("Unexpected domain call"); };
  const decisions: DecisionsApi = {
    dispatches: { list: unused, read: unused, admit: unused, finish: unused, recover: unused, nextSequence: unused },
    create: unused, answer: unused, undo: unused, commit: unused, commitOverdue: unused,
    agentResolve: unused, agentUpdate: unused,
    async list(filter) {
      return [...rows.values()].filter((d) => (!filter?.sessionKey || d.source.sessionKey === filter.sessionKey)
        && (!filter?.status || filter.status.includes(d.status)));
    },
    async get(id) { return rows.get(id); },
    async setDelivery(id, revision, delivery, claim) {
      const row = rows.get(id);
      if (!row || row.revision !== revision) throw new DecisionConflictError(id);
      return put({ ...row, revision: revision + 1, delivery, promptClaim: claim === undefined ? row.promptClaim : claim ?? undefined });
    },
    async retireSession(sessionKey, sessionId, reason) {
      const rows = (await this.list({ sessionKey })).filter((d) => d.source.sessionId === sessionId);
      return rows.map((d) => put(d.status === "open" || d.status === "pending"
        ? { ...d, status: "withdrawn", withdrawnReason: reason }
        : { ...d, delivery: { state: "undeliverable", error: reason } }));
    },
    onChange(notify) { listeners.add(notify); return () => listeners.delete(notify); },
  };
  return { decisions, rows, put, changes };
}
