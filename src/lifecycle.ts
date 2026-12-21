import { knowledgeRevision } from "./knowledge.js";
import { DecisionConflictError, DecisionRuleError } from "./decisions-api.js";
import {
  MAX_OPEN_BLOCKING_PER_SESSION,
  UNDO_WINDOW_MS,
  type AgentCaller,
  type AgentUpdatePatch,
  type Answer,
  type AnswerInput,
  type AnswerPerson,
  type CreateDecisionInput,
  type Decision,
  type Delivery,
  type PromptClaim,
} from "./types.js";

function required(value: string, name: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new DecisionRuleError(`${name} is required`);
  return value.trim();
}

export function newDecision(
  id: string,
  input: CreateDecisionInput,
  all: Decision[],
  now: number,
): Decision {
  const { source, options } = input;
  required(source.sessionKey, "Session key");
  required(source.sessionId, "Session ID");
  required(source.toolCallId, "Tool call ID");
  required(input.title, "Title");
  required(input.context, "Context");
  if (options.length < 2 || options.length > 6) throw new DecisionRuleError("Provide 2–6 options");
  const ids = new Set<string>();
  for (const option of options) {
    const key = required(option.id, "Option ID");
    required(option.label, "Option label");
    if (ids.has(key)) throw new DecisionRuleError("Option IDs must be unique");
    ids.add(key);
    if (option.irreversible && option.recommended) {
      throw new DecisionRuleError("Irreversible options cannot be recommended");
    }
  }
  if (options.filter((option) => option.recommended).length > 1) {
    throw new DecisionRuleError("Recommend at most one option");
  }
  const blocking = all.filter(
    (d) =>
      d.blocking &&
      (d.status === "open" || d.status === "pending") &&
      d.source.sessionKey === source.sessionKey &&
      d.source.sessionId === source.sessionId,
  );
  return {
    ...input,
    id,
    revision: 1,
    status: "open",
    createdAt: now,
    blocking: input.blocking && blocking.length < MAX_OPEN_BLOCKING_PER_SESSION,
    history: [],
    effects: [],
    delivery: { state: "none" },
  };
}

function choice(d: Decision, input: AnswerInput): AnswerInput {
  switch (input.kind) {
    case "option":
      if (!d.options.some((o) => o.id === input.optionId))
        throw new DecisionRuleError("Unknown option");
      return { kind: "option", optionId: input.optionId };
    case "text":
      return { kind: "text", text: required(input.text, "Answer") };
    case "close": {
      if (input.text !== undefined && typeof input.text !== "string") {
        throw new DecisionRuleError("Close reason must be text");
      }
      const text = input.text?.trim();
      return text ? { kind: "close", text } : { kind: "close" };
    }
    default:
      throw new DecisionRuleError("Unknown answer kind");
  }
}

export function answer(
  d: Decision, input: AnswerInput, opId: string, now: number, person?: AnswerPerson,
): Decision {
  if (d.status === "withdrawn" || d.status === "pending") throw new DecisionConflictError(d.id);
  if (
    (d.delivery.channel === "new-session" && d.delivery.state === "sent") ||
    (d.answer?.kind === "option" &&
      d.options.some((o) => o.id === d.answer?.optionId && o.startsSession))
  ) {
    throw new DecisionRuleError("This work continues in its own session. Make changes there.");
  }
  const answer: Answer = {
    ...choice(d, input),
    revision: (d.answer?.revision ?? 0) + 1,
    by: "person",
    ...(person ? { person } : {}),
    at: now,
  };
  return {
    ...d,
    status: "pending",
    pending: {
      opId,
      answer,
      commitAt: now + UNDO_WINDOW_MS,
      previous: d.answer ? { status: d.status, answer: d.answer } : { status: d.status },
    },
  };
}

function pendingAnswer(d: Decision, opId: string) {
  if (d.status !== "pending" || !d.pending || d.pending.opId !== opId) {
    throw new DecisionConflictError(d.id, "This answer is no longer pending");
  }
  return d.pending;
}

export function undo(d: Decision, opId: string, now: number): Decision {
  const { commitAt, previous } = pendingAnswer(d, opId);
  if (now >= commitAt) throw new DecisionConflictError(d.id, "The undo window has expired");
  const { pending, ...rest } = d;
  return { ...rest, ...previous };
}

export function commit(d: Decision, opId: string, now: number, admitted = false): Decision {
  const { answer } = pendingAnswer(d, opId);
  const { pending, ...rest } = d;
  const delivered = admitted || !!d.delivery.admitted || ["sent", "in-prompt", "uncertain", "not-needed"].includes(d.delivery.state);
  const unsentCorrection = !delivered && d.delivery.correction === true;
  const replacesRevision = delivered
    ? d.answer?.revision
    : unsentCorrection
      ? d.delivery.replacesRevision
      : undefined;
  return {
    ...rest,
    status: answer.kind === "close" ? "closed" : "answered",
    answer: { ...answer, committedAt: now },
    history: d.answer ? [...d.history, d.answer] : d.history,
    delivery: {
      state: "queued",
      answerRevision: answer.revision,
      correction: delivered || unsentCorrection,
      ...(replacesRevision !== undefined ? { replacesRevision } : {}),
    },
  };
}

function checkCaller(d: Decision, caller: AgentCaller) {
  if (d.source.sessionKey !== caller.sessionKey || d.source.sessionId !== caller.sessionId) {
    throw new DecisionRuleError("This decision belongs to a different session");
  }
}

export function agentResolve(
  d: Decision,
  caller: AgentCaller,
  summary: string,
  now: number,
): Decision {
  checkCaller(d, caller);
  if (d.status !== "open") throw new DecisionConflictError(d.id);
  return {
    ...d,
    status: "answered",
    answer: { kind: "text", text: required(summary, "Summary"), revision: 1, by: "agent", at: now },
    delivery: { state: "not-needed", answerRevision: 1 },
  };
}

function withdraw(d: Decision, reason: string, now: number): Decision {
  if (d.status !== "open" && d.status !== "pending") throw new DecisionConflictError(d.id);
  const { pending, promptClaim, ...rest } = d;
  return {
    ...rest,
    status: "withdrawn",
    withdrawnReason: required(reason, "Reason"),
    withdrawnAt: now,
  };
}

function reportsLaunchSave(d: Decision, caller: AgentCaller, patch: AgentUpdatePatch) {
  const { answer, delivery } = d;
  return delivery.channel === "new-session" && answer?.by === "person" &&
    delivery.answerRevision === answer.revision && d.source.agentId === caller.agentId &&
    delivery.newSessionKey === caller.sessionKey && delivery.reservedSessionId === caller.sessionId &&
    patch.context === undefined && !patch.withdraw && patch.effects?.length === 1 &&
    knowledgeRevision(patch.effects[0].ref) === answer.revision;
}

export function agentUpdate(
  d: Decision,
  caller: AgentCaller,
  patch: AgentUpdatePatch,
  now: number,
): Decision {
  const launchSave = reportsLaunchSave(d, caller, patch);
  if (!launchSave) checkCaller(d, caller);
  if (d.status === "withdrawn") throw new DecisionConflictError(d.id);
  if (patch.context === undefined && !patch.withdraw && !patch.effects?.length) {
    throw new DecisionRuleError("Supply context, effects or a withdrawal reason");
  }
  let next = d;
  if (patch.context !== undefined) {
    if (d.status !== "open") throw new DecisionRuleError("Only open decisions accept context");
    next = { ...next, context: required(patch.context, "Context") };
  }
  if (patch.effects?.length) {
    if (!d.answer) throw new DecisionRuleError("An effect requires a committed answer");
    const current = d.answer;
    const effects = patch.effects.map((effect) => {
      // A save report can arrive after a newer answer committed.
      const answerRevision = knowledgeRevision(effect.ref) ?? current.revision;
      if (answerRevision !== current.revision && !d.history.some((a) => a.revision === answerRevision)) {
        throw new DecisionRuleError("Unknown answer revision");
      }
      const text = launchSave ? "Saved to Knowledge" : required(effect.text, "Effect");
      return { ...effect, text, answerRevision, at: now };
    });
    next = { ...next, effects: [...d.effects, ...effects] };
  }
  return patch.withdraw ? withdraw(next, patch.withdraw.reason, now) : next;
}

export function needsRetirement(d: Decision): boolean {
  if (d.status === "open" || d.status === "pending") return true;
  if (d.status === "withdrawn") return false;
  const delivery = d.delivery;
  return !!d.promptClaim || ["queued", "failed", "uncertain", "in-prompt"].includes(delivery.state) ||
    !!delivery.awaitingSettlement || (delivery.channel === "new-session" && delivery.state === "sent" &&
      !delivery.sourceNotified && !delivery.sourceRetired && delivery.sourceNotice?.state !== "undeliverable");
}

export function retire(d: Decision, reason: string, now: number): Decision | undefined {
  if (!needsRetirement(d)) return;
  const { promptClaim, ...row } = d;
  const { awaitingSettlement, preparing, ...delivery } = d.delivery;
  if (d.status === "open" || d.status === "pending") return withdraw({ ...d, delivery }, reason, now);
  if (delivery.state === "sent" && !awaitingSettlement && delivery.channel !== "new-session") return row;
  if (delivery.channel === "new-session" && delivery.state === "sent" && !awaitingSettlement) {
    return { ...row, delivery: { ...delivery, sourceRetired: true } };
  }
  return { ...row, delivery: { ...delivery, state: "undeliverable", error: reason, at: now } };
}

export function setDelivery(d: Decision, delivery: Delivery, claim?: PromptClaim | null): Decision {
  if (
    !d.answer ||
    d.status === "withdrawn" ||
    (delivery.answerRevision !== undefined && d.answer.revision !== delivery.answerRevision)
  ) {
    throw new DecisionConflictError(d.id);
  }
  return { ...d, delivery, promptClaim: claim === undefined ? d.promptClaim : claim ?? undefined };
}
