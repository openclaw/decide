import type { Answer, Decision } from "./types.js";

function quote(text: string): string {
  return JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function describe(decision: Decision, answer: Answer): string {
  if (answer.kind === "close") {
    return `closed without an answer${answer.text ? `: ${quote(answer.text)}` : ""}`;
  }
  if (answer.kind === "option") {
    const option = decision.options.find((item) => item.id === answer.optionId);
    return quote(option?.label ?? answer.optionId ?? "");
  }
  return quote(answer.text ?? "");
}

function resolvedLine(decision: Decision): string {
  const { id, answer, delivery, history, effects } = decision;
  if (!answer) throw new Error(`${id} has no committed answer`);
  const current = describe(decision, answer);
  const previous = history.find((entry) => entry.revision === delivery.replacesRevision);
  if (delivery.correction && previous) {
    const earlier = effects.filter((effect) => effect.answerRevision === previous.revision);
    const acted = earlier.length ? ` You already did: ${earlier.map((effect) => quote(effect.text)).join("; ")}.` : "";
    return `- ${id} changed: was ${describe(decision, previous)}, now ${current}.${acted} Undo what you can and say what you can't.`;
  }
  return `- ${id} ${quote(decision.title)} → ${current}`;
}

export function formatAnswers(decisions: Decision[]): string {
  return ["Decisions resolved in Decide:", ...decisions.map(resolvedLine), "Report what you did with decision_update."].join("\n");
}

export function formatOpen(decisions: Decision[]): string {
  return [
    "Open decisions in Decide (use decision_resolve if the person settles one in this conversation):",
    ...decisions.map((item) => `- ${item.id} (${item.blocking ? "blocking" : "advisory"}) ${quote(item.title)}`),
  ].join("\n");
}

export function formatStarted(decisions: Decision[]): string {
  return [
    "Decisions answered in Decide that started new sessions (the work continues there, not here):",
    ...decisions.map((item) => {
      const option = item.options.find((o) => o.id === item.answer?.optionId);
      return `- ${item.id} ${quote(item.title)} → ${quote(option?.label ?? "")}; new session: ${item.delivery.newSessionKey ?? "unknown"}`;
    }),
  ].join("\n");
}

export function formatNewSession(decision: Decision): string {
  const option = decision.options.find((o) => o.id === decision.answer?.optionId);
  if (!option) throw new Error(`${decision.id} has no selected option`);
  return [
    "This session was started from Decide because the person chose an answer that starts new work. You are that new session: do the work here, and do not create another session.",
    `Question (${decision.id}): ${quote(decision.title)}`,
    `Person's answer: ${quote(option.label)}`,
    `Context from the agent that asked: ${quote(decision.context)}`,
    ...(option.detail ? [`Selected option details: ${quote(option.detail)}`] : []),
  ].join("\n");
}
