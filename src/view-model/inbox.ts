import { answerSummary } from "../format.js";
import { isKnowledgeEffect } from "../knowledge.js";
import type { DecisionView, TranscriptResult } from "../protocol.js";
import { fallbackTitle } from "../session-title.js";
import { matchesAnchor } from "../transcript.js";
import type { AnswerInput, DecisionOption, DeliveryState } from "../types.js";

export type Tab = "open" | "done";
export type Inbox = Record<Tab, DecisionView[]> & { pending: DecisionView[] };

export function inbox(rows: DecisionView[]): Inbox {
  // The two list requests can straddle a transition. Keep the newest revision.
  const unique = new Map<string, DecisionView>();
  for (const row of rows) {
    if ((unique.get(row.id)?.revision ?? -1) < row.revision) unique.set(row.id, row);
  }
  const all = [...unique.values()];
  const urgency = { high: 2, normal: 1, low: 0 };
  return {
    open: all
      .filter((d) => d.status === "open")
      .sort(
        (a, b) =>
          Number(b.blocking) - Number(a.blocking) ||
          urgency[b.urgency] - urgency[a.urgency] ||
          a.createdAt - b.createdAt,
      ),
    done: all
      .filter((d) => d.status !== "open" && d.status !== "pending")
      .sort((a, b) => (b.answer?.at ?? b.createdAt) - (a.answer?.at ?? a.createdAt)),
    pending: all
      .filter((d) => d.status === "pending" && d.pending)
      .sort((a, b) => b.pending!.commitAt - a.pending!.commitAt),
  };
}

export function sessionBadge(
  rows: readonly DecisionView[],
  { sessionKey, agentId }: { sessionKey: string; agentId?: string },
) {
  if (!sessionKey || !agentId) return;
  const open = rows.filter(
    (d) => d.status === "open" && d.source.sessionKey === sessionKey && d.source.agentId === agentId,
  );
  if (!open.length) return;
  const blocking = open.filter((d) => d.blocking).length;
  const count = `${open.length} open`;
  const noun = open.length === 1 ? "decision" : "decisions";
  return {
    label: blocking ? `${count} · ${blocking} blocking` : count,
    ariaLabel: `Open Decide for this session: ${count} ${noun}${blocking ? `, ${blocking} blocking` : ""}`,
    blocking,
  };
}

export function sections(data: Inbox, tab: Tab) {
  return (
    tab === "done"
      ? [{ title: "Recently decided", rows: data.done }]
      : [
          { title: "Agents waiting on you", rows: data.open.filter((d) => d.blocking) },
          { title: "When you have a moment", rows: data.open.filter((d) => !d.blocking) },
        ]
  ).filter((section) => section.rows.length);
}

export function selectedRow(
  rows: DecisionView[],
  selected?: string,
  previous: DecisionView[] = [],
) {
  const index = previous.findIndex((d) => d.id === selected);
  return rows.find((d) => d.id === selected) ?? rows[Math.max(0, index)] ?? rows[0];
}

export function remaining(commitAt: number, now: number) {
  return Math.max(0, Math.ceil((commitAt - now) / 1000));
}

export function sessionName(d: DecisionView) {
  return d.sessionTitle?.trim() || fallbackTitle(d.source);
}

export function age(time: number, now = Date.now()) {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function knowledgeStatus(d: DecisionView) {
  const saved = d.effects.some((effect) => effect.answerRevision === d.answer?.revision && isKnowledgeEffect(effect));
  return saved ? " · Saved to Knowledge" : "";
}

export function summary(d: DecisionView) {
  const a = d.answer;
  if (d.status === "withdrawn") return d.withdrawnReason || "Withdrawn";
  if (!a) return "No answer";
  return answerSummary(d.options, a);
}

const states: Record<DeliveryState, string> = {
  none: "Not sent yet.",
  queued: "Waiting to be sent.",
  "in-prompt": "Included in the agent’s current turn.",
  sent: "Sent to the agent.",
  uncertain: "Delivery couldn’t be confirmed.",
  failed: "Delivery failed.",
  undeliverable: "The original session is no longer available.",
  "not-needed": "No delivery needed.",
};

function startsSession(d: DecisionView) {
  return (
    d.answer?.kind === "option" &&
    d.options.some((o) => o.id === d.answer?.optionId && o.startsSession)
  );
}

function startedSession(d: DecisionView) {
  return d.delivery.state === "sent" && d.delivery.channel === "new-session";
}

export function settledAction(d: DecisionView) {
  if (d.status === "withdrawn" || d.delivery.state === "undeliverable") return;
  if (startedSession(d)) {
    const sessionKey = d.delivery.newSessionKey;
    if (sessionKey) return { sessionKey, agentId: d.source.agentId };
    return;
  }
  if (!startsSession(d)) return "change" as const;
}

export function delivery(d: DecisionView) {
  if (d.delivery.awaitingSettlement) return "Queued or running in the agent’s session.";
  if (d.delivery.state === "undeliverable" && d.delivery.error) return d.delivery.error;
  if (startedSession(d)) {
    const notice = d.delivery.sourceNotice;
    if (notice?.state === "undeliverable") {
      return `This answer started its own session. Couldn’t notify the original session. ${notice.error ?? ""}`.trim();
    }
    return "This answer started its own session. Make changes there.";
  }
  return states[d.delivery.state];
}

export function changeNotice(d: DecisionView) {
  const effects = d.effects.filter((effect) => effect.answerRevision === d.answer?.revision && !isKnowledgeEffect(effect));
  if (effects.length) {
    const text = effects.map((e) => e.text.trim().replace(/\.$/, "")).join("; ");
    return `The agent already acted on this: ${text}. Your new answer goes to it as a correction. It will undo what it can and tell you what it can't.`;
  }
  if (
    d.answer?.by !== "agent" &&
    !d.delivery.correction &&
    ["none", "queued", "failed"].includes(d.delivery.state)
  ) {
    return "This hasn't been sent yet, so changing it just replaces it.";
  }
  return "The agent already has your answer. The change goes to it as a correction.";
}

export type Choice = DecisionOption | "other" | undefined;
export function initialChoice(d: DecisionView): Choice {
  if (d.status === "open") return d.options.find((o) => o.recommended && !o.irreversible);
}

export function answerFor(
  choice: Choice,
  text: string,
  explicitSend: boolean,
): AnswerInput | undefined {
  if (choice === "other") return text.trim() ? { kind: "text", text: text.trim() } : undefined;
  if (!choice || (choice.irreversible && !explicitSend)) return;
  return { kind: "option", optionId: choice.id };
}

export function closeAnswer(reason: string): AnswerInput {
  return reason.trim() ? { kind: "close", text: reason.trim() } : { kind: "close" };
}

export const shortcuts = {
  j: "Next decision",
  k: "Previous decision",
  "1–9": "Choose an option",
  r: "Something else",
  Enter: "Send",
  "⌘/Ctrl + Enter": "Send written answer or close",
  c: "Show or hide conversation",
  x: "Close without answering",
  u: "Undo",
  "?": "Keyboard shortcuts",
  Escape: "Cancel",
};

export function shortcut(key: string, editingText: boolean, modified: boolean) {
  if (editingText && modified && key === "Enter") return "submitText";
  if (modified) return;
  if (key === "Escape") return key;
  if (editingText) return;
  if (/^[1-9]$/.test(key)) return Number(key) - 1;
  if (Object.hasOwn(shortcuts, key)) return key as keyof typeof shortcuts;
}

export function anchorIndex(result: TranscriptResult, toolCallId: string) {
  return result.anchorFound
    ? result.items.findIndex((i) => i.kind === "decision" && matchesAnchor(i.toolCallId, toolCallId))
    : -1;
}

export function anchorScroll(top: number, height: number, scrollHeight: number) {
  return Math.max(0, Math.min(top - height / 3, scrollHeight - height));
}
