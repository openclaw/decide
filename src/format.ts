import { isKnowledgeEffect, knowledgeRecord, knowledgeRecordPrefix } from "./knowledge.js";
import type { Answer, Decision, Delivery } from "./types.js";

/** A lost legacy prompt claim may already have shown this answer to the agent. */
export function mayRepeat(d: Delivery): boolean {
  return !!d.mayRepeat || (d.state === "uncertain" && d.channel === "prompt");
}

function quote(text: string | object): string {
  return JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function answerSummary(options: Decision["options"], a: Answer) {
  if (a.kind === "close")
    return a.text ? `Closed without answering: ${a.text}` : "Closed without answering";
  if (a.kind === "text") return a.text || "No answer";
  return options.find((o) => o.id === a.optionId)?.label ?? "Selected an option";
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
  if (delivery.channel === "new-session" && delivery.state === "sent") {
    return `- ${id} ${quote(decision.title)} → ${current}; started a new session: ${delivery.newSessionKey ?? "unknown"}. The work continues there, not here.`;
  }
  const previous = history.find((entry) => entry.revision === delivery.replacesRevision);
  if (delivery.correction && previous) {
    const earlier = effects.filter((effect) => effect.answerRevision === previous.revision && !isKnowledgeEffect(effect));
    const acted = earlier.length ? ` You already did: ${earlier.map((effect) => quote(effect.text)).join("; ")}.` : "";
    return `- ${id} changed: was ${describe(decision, previous)}, now ${current}.${acted} Undo what you can and say what you can't.`;
  }
  const repeat = mayRepeat(delivery) ? " This answer may have reached you in an earlier turn; if you already acted on it, don't repeat that work." : "";
  return `- ${id} ${quote(decision.title)} → ${current}${repeat}`;
}

function knowledgeLines(d: Decision) {
  const record = knowledgeRecord(d);
  return record ? [knowledgeRecordPrefix + quote(record)] : [];
}

export function formatAnswers(decisions: Decision[]): string {
  const records = decisions.flatMap((d) => {
    // Launches hand off in the destination, never in the source notification.
    if (d.delivery.channel === "new-session" || d.options.some((o) => o.id === d.answer?.optionId && o.startsSession)) return [];
    return knowledgeLines(d);
  });
  return ["Decisions resolved in Decide:", ...decisions.map(resolvedLine), ...records,
    "Report what you did with decision_update."].join("\n");
}

export function formatOpen(decisions: Decision[]): string {
  return [
    "Open decisions in Decide (use decision_resolve if the person settles one in this conversation):",
    ...decisions.map((item) => `- ${item.id} (${item.blocking ? "blocking" : "advisory"}) ${quote(item.title)}`),
  ].join("\n");
}

export const launchHeader = "This session was started from Decide because the person chose an answer that starts new work. You are that new session: do the work here, and do not create another session.";

export function formatNewSession(decision: Decision): string {
  const option = decision.options.find((o) => o.id === decision.answer?.optionId);
  if (!option) throw new Error(`${decision.id} has no selected option`);
  return [
    launchHeader,
    `Question (${decision.id}): ${quote(decision.title)}`,
    `Person's answer: ${quote(option.label)}`,
    `Context from the agent that asked: ${quote(decision.context)}`,
    ...(option.detail ? [`Selected option details: ${quote(option.detail)}`] : []),
    ...knowledgeLines(decision),
  ].join("\n");
}
