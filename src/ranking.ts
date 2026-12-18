import type { ListParams, ListResult } from "./protocol.js";
import { DECISION_STORE_CAPACITY, type Decision } from "./types.js";

const urgency = { high: 0, normal: 1, low: 2 };

function rankOpen(a: Decision, b: Decision) {
  return (
    Number(b.blocking) - Number(a.blocking) ||
    urgency[a.urgency] - urgency[b.urgency] ||
    a.createdAt - b.createdAt ||
    Number(a.id.slice(2)) - Number(b.id.slice(2))
  );
}

function doneAt(d: Decision) {
  return d.withdrawnAt ?? d.answer?.at ?? d.createdAt;
}

export function decisionList(all: Decision[], { view, sessionKey }: ListParams): ListResult {
  const decisions = all.filter((d) => {
    const open = d.status === "open" || d.status === "pending";
    return (
      open === (view === "open") && (sessionKey === undefined || d.source.sessionKey === sessionKey)
    );
  });
  decisions.sort(view === "open" ? rankOpen : (a, b) => doneAt(b) - doneAt(a));
  return { decisions, storeFull: all.length >= DECISION_STORE_CAPACITY };
}
