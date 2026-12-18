import type { AnswerInput, Decision, DecisionId } from "./types.js";

export const humanScope = "operator.admin";
export const decisionReceipt = { id: "decision-receipt", version: 1 } as const;
export const decisionCard = { id: "decision-card", version: 1 } as const;

/** Gateway methods the Decide page calls with host.request. All require operator.admin. */
export const DecideMethods = {
  list: "decide.list",
  get: "decide.get",
  receipt: "decide.receipt",
  answer: "decide.answer",
  undo: "decide.undo",
  commitNow: "decide.commitNow",
  transcript: "decide.transcript",
} as const;

export type DecisionView = Decision & {
  sessionTitle?: string;
};

export type ListParams = { view: "open" | "done"; sessionKey?: string };
export type ListResult = { decisions: DecisionView[]; storeFull: boolean };

export type GetParams = {
  id: DecisionId;
  source?: { sessionKey: string; agentId?: string; toolCallId: string };
};
export type GetResult = { decision: DecisionView };
export type ReceiptItem = { id: string; title: string; answer: string; effects: string[] };

/** Used for first answers and for changes; the server decides which from the current status. */
export type AnswerParams = { id: DecisionId; expectedRevision: number; answer: AnswerInput };
export type AnswerResult = { decision: DecisionView; opId: string; commitAt: number };

export type UndoParams = { id: DecisionId; opId: string };
export type UndoResult = { decision: DecisionView };

export type CommitNowParams = { id: DecisionId; opId: string };
export type CommitNowResult = { decision: DecisionView };

export type TranscriptParams = { agentId: string; sessionKey: string; anchorToolCallId?: string };
export type TranscriptItem =
  | { kind: "user"; text: string; at?: number }
  | { kind: "agent"; text: string; at?: number }
  | { kind: "decision"; decisionId: DecisionId; toolCallId: string; title: string }
  | { kind: "delivery"; text: string; at?: number }
  | { kind: "gap"; count: number };
export type TranscriptResult = {
  items: TranscriptItem[];
  anchorFound: boolean;
  sessionTitle?: string;
};

/** Feature event payload. Content-free: clients refetch. */
export type ChangedEvent = { revision: number; sessionKey?: string };
