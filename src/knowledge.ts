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
export const knowledgeGuidance = `Skip Knowledge records silently if Knowledge tools are unavailable. Find each decision’s active claim by reported ref, else knowledge_grep by D-ID. Attach exact JSON programmatically with knowledge_attach (sequential chunks, ≤48 KiB decoded each). Use returned evidence, attribution and claim. If no active claim exists, knowledge_create_claim once (claim_kind: decision, assertion_origin: source). If found, knowledge_correct changes (full replacement); never duplicate. Verify, then decision_update with effect {text:"Saved to Knowledge",ref:"knowledge:<claimId>@r<answerRevision>"} using the active claim ID.`;

function correctionTarget(d: Decision) {
  if (!d.delivery.correction) return;
  // A correction may be admitted before the earlier turn reports its save.
  let latest: Effect | undefined;
  for (const effect of d.effects) {
    if (isKnowledgeEffect(effect) && effect.answerRevision < d.answer!.revision &&
        (!latest || effect.answerRevision >= latest.answerRevision)) latest = effect;
  }
  return latest?.ref;
}

function excerpt(text: string, limit: number, suffix: string) {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return prefix + suffix;
}

export function knowledgeRecord(d: Decision) {
  const { id, title, context, options, answer } = d;
  if (answer?.by !== "person") return;
  const selected = options.find((option) => option.id === answer.optionId);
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
    question: title, context: excerpt(context, 360, "…"),
    options: options.map(({ id, label }) => ({ id, label })),
    answer: { kind: answer.kind, optionId: answer.optionId, detail: selected?.detail, text: answer.text },
    claim: excerpt(`${id} r${answer.revision}: ${title} — ${name} ${action}`,
      2048, "… (full answer in the attached record)"),
    replacesRevision: d.delivery.correction ? d.delivery.replacesRevision : undefined,
    priorClaimRef: correctionTarget(d),
  };
}
