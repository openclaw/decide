export type DecisionId = string;

export type DecisionStatus = "open" | "pending" | "answered" | "closed" | "withdrawn";

export type Urgency = "low" | "normal" | "high";

export type DecisionOption = {
  id: string;
  label: string;
  detail?: string;
  recommended?: boolean;
  irreversible?: boolean;
  startsSession?: boolean;
};

export type DecisionSource = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  toolCallId: string;
  runId?: string;
};

export type AnswerKind = "option" | "text" | "close";

export type AnswerPerson = { profileId: string; displayName?: string };

export type Answer = {
  revision: number;
  kind: AnswerKind;
  optionId?: string;
  text?: string;
  by: "person" | "agent";
  person?: AnswerPerson;
  committedAt?: number;
  at: number;
};

export type AnswerInput =
  | { kind: "option"; optionId: string }
  | { kind: "text"; text: string }
  | { kind: "close"; text?: string };

export type PendingAnswer = {
  opId: string;
  answer: Answer;
  commitAt: number;
  previous: { status: DecisionStatus; answer?: Answer };
};

export type DeliveryState =
  | "none"
  | "queued"
  | "in-prompt"
  | "sent"
  | "uncertain"
  | "failed"
  | "undeliverable"
  | "not-needed";

export type PromptClaim = {
  answerRevision: number;
  runId: string;
  batchId: string;
  expiresAt: number;
  context?: string;
};

type DispatchState = {
  state: DeliveryState;
  channel?: "prompt" | "event" | "new-session";
  answerRevision?: number;
  batchId?: string;
  journalSlot?: number;
  runId?: string;
  newSessionKey?: string;
  correction?: boolean;
  replacesRevision?: number;
  preparing?: boolean;
  reservedSessionId?: string;
  admitted?: boolean;
  awaitingSettlement?: boolean;
  /** An earlier prompt may already have carried this answer to the agent. */
  mayRepeat?: boolean;
  at?: number;
  error?: string;
};

export type Delivery = DispatchState & {
  sourceNotice?: DispatchState;
  sourceNotified?: boolean;
  sourceRetired?: boolean;
};

export type Effect = {
  text: string;
  ref?: string;
  at: number;
  answerRevision: number;
};

export type Decision = {
  id: DecisionId;
  revision: number;
  source: DecisionSource;
  title: string;
  context: string;
  options: DecisionOption[];
  blocking: boolean;
  urgency: Urgency;
  createdAt: number;
  status: DecisionStatus;
  answer?: Answer;
  pending?: PendingAnswer;
  history: Answer[];
  delivery: Delivery;
  promptClaim?: PromptClaim;
  effects: Effect[];
  withdrawnReason?: string;
  withdrawnAt?: number;
};

export type CreateDecisionInput = {
  source: DecisionSource;
  title: string;
  context: string;
  options: DecisionOption[];
  blocking: boolean;
  urgency: Urgency;
};

export type AgentCaller = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
};

export type AgentUpdatePatch = {
  effects?: Array<{ text: string; ref?: string }>;
  context?: string;
  withdraw?: { reason: string };
};

export const UNDO_WINDOW_MS = 4_000;
export const MAX_OPEN_BLOCKING_PER_SESSION = 3;
export const DECISION_STORE_CAPACITY = 2_000;
