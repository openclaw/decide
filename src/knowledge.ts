import type { Decision, Effect } from "./types.js";

export function knowledgeRevision(ref?: string): number | undefined {
  const match = /^knowledge:[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}@r([1-9]\d*)$/.exec(ref ?? "");
  if (match && Number.isSafeInteger(Number(match[1]))) return Number(match[1]);
}

export function isKnowledgeEffect(effect: Effect) {
  return knowledgeRevision(effect.ref) === effect.answerRevision;
}

// Interim handoff to the receiving agent until Knowledge supports direct saves.
export const knowledgeRecordPrefix = "Knowledge record: ";
export const knowledgeGuidance = `Skip Knowledge records silently if Knowledge tools are unavailable. Otherwise check knowledge_grep by decision ID first. Attach each record’s exact JSON programmatically with knowledge_attach. Use returned evidence, supplied attribution and claim with knowledge_create_claim (claim_kind: decision, assertion_origin: source). On changes use knowledge_correct (full replacement) for the active claim; never duplicate. Verify, then decision_update with effect {text:"Saved to Knowledge",ref:"knowledge:<claimId>@r<answerRevision>"} using the new claim ID.`;

function correctionTarget(d: Decision) {
  if (!d.delivery.correction) return;
  // A correction may be admitted before the earlier turn reports its save.
  let latest: Effect | undefined;
  for (const effect of d.effects) {
    if (isKnowledgeEffect(effect) && effect.answerRevision < d.answer!.revision &&
        (!latest || effect.answerRevision >= latest.answerRevision)) latest = effect;
  }
  return latest?.ref ?? `${d.id} r${d.delivery.replacesRevision}`;
}

export function knowledgeRecord(d: Decision) {
  const { id, title, context, options, answer } = d;
  if (answer?.by !== "person" || d.delivery.channel === "new-session") return;
  const selected = options.find((option) => option.id === answer.optionId);
  if (selected?.startsSession) return;
  const name = answer.person?.displayName ?? answer.person?.profileId ?? "Unidentified person";
  const action = answer.kind === "close"
    ? `closed without answering${answer.text ? `: ${answer.text}` : ""}`
    : answer.kind === "text" ? `answered: ${answer.text}` : `chose: ${selected?.label ?? answer.optionId}`;
  return {
    id, answerRevision: answer.revision,
    ...(answer.committedAt !== undefined
      ? { committedAt: new Date(answer.committedAt).toISOString() }
      : { answeredAt: new Date(answer.at).toISOString() }),
    profileId: answer.person?.profileId, attribution: `${name} via Decide`,
    question: title, context: context.length > 360 ? `${context.slice(0, 360)}…` : context,
    options: options.map(({ id, label }) => ({ id, label })),
    answer: { kind: answer.kind, optionId: answer.optionId, detail: selected?.detail, text: answer.text },
    claim: `${id} r${answer.revision}: ${title} — ${name} ${action}`,
    correct: correctionTarget(d),
  };
}
