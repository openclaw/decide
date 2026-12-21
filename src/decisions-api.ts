import type {
  AgentCaller,
  AgentUpdatePatch,
  AnswerInput,
  AnswerPerson,
  CreateDecisionInput,
  Decision,
  DecisionId,
  DecisionStatus,
  Delivery,
  PromptClaim,
} from "./types.js";

export class DecisionConflictError extends Error {
  constructor(
    readonly id: DecisionId,
    message = `Decision ${id} changed; reload and try again`,
  ) {
    super(message);
    this.name = "DecisionConflictError";
  }
}

export class DecisionNotFoundError extends Error {
  constructor(readonly id: DecisionId) {
    super(`Decision ${id} was not found`);
    this.name = "DecisionNotFoundError";
  }
}

export class DecisionRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionRuleError";
  }
}

export class DecisionStoreFullError extends Error {
  constructor() {
    super("Decide is full; close or clear old decisions before adding more");
    this.name = "DecisionStoreFullError";
  }
}

export type DecisionListFilter = {
  status?: DecisionStatus[];
  sessionKey?: string;
};

export type DecisionChange = {
  decision: Decision;
  previous?: Decision;
};

/**
 * Domain API over the durable store. Every mutation is a compare-and-apply on
 * `Decision.revision`; a stale `expectedRevision` throws DecisionConflictError.
 */
export interface DecisionsApi {
  dispatches: ReturnType<typeof import("./dispatch-record.js").dispatchJournal>;
  create(input: CreateDecisionInput): Promise<{ decision: Decision; deduped: boolean }>;
  get(id: DecisionId): Promise<Decision | undefined>;
  list(filter?: DecisionListFilter): Promise<Decision[]>;

  /** open → pending, or answered/closed → pending for a change. Returns the pending decision. */
  answer(id: DecisionId, expectedRevision: number, input: AnswerInput, person?: AnswerPerson): Promise<Decision>;
  /** pending → previous state. Rejected once commitAt has passed. */
  undo(id: DecisionId, opId: string): Promise<Decision>;
  /** pending → answered/closed with delivery queued, in one transition. */
  commit(id: DecisionId, opId: string): Promise<Decision>;
  /** Commits every pending answer whose commitAt is at or before `now`. */
  commitOverdue(now?: number): Promise<Decision[]>;

  agentResolve(id: DecisionId, caller: AgentCaller, summary: string): Promise<Decision>;
  agentUpdate(id: DecisionId, caller: AgentCaller, patch: AgentUpdatePatch): Promise<Decision>;

  /** Withdraws open/pending decisions and marks answered-but-undelivered ones undeliverable. */
  retireSession(sessionKey: string, sessionId: string, reason: string): Promise<Decision[]>;

  /** Delivery bookkeeping, guarded by revision. */
  setDelivery(id: DecisionId, expectedRevision: number, delivery: Delivery, claim?: PromptClaim | null): Promise<Decision>;

  onChange(listener: (change: DecisionChange) => void): () => void;
}
