import { isKnowledgeEffect } from "../knowledge.js";
import type { DecisionView } from "../protocol.js";
import {
  age,
  answerFor,
  changeNotice,
  closeAnswer,
  delivery,
  initialChoice,
  knowledgeStatus,
  settledAction,
  summary,
  type Choice,
} from "../view-model/inbox.js";
import { button, el, linked } from "./dom.js";
import type { Actions } from "./surface.js";

function settled(d: DecisionView) {
  const box = el("div", "settled");
  const who =
    d.status === "withdrawn"
      ? "Withdrawn"
      : d.answer?.by === "agent"
        ? "Settled by the agent in conversation"
        : "You decided";
  box.append(
    el("div", "sub", d.answer ? `${who} · ${age(d.answer.at)}${knowledgeStatus(d)}` : who),
    linked("div", "answer", summary(d)),
  );
  if (d.status !== "withdrawn") box.append(el("div", "sub", delivery(d)));
  for (const effect of d.effects) {
    if (isKnowledgeEffect(effect)) continue;
    const prefix =
      d.answer?.revision === effect.answerRevision ? "Agent reported" : "On an earlier answer";
    box.append(
      linked("div", "effect", `${prefix}: ${effect.text}${effect.ref ? ` · ${effect.ref}` : ""}`),
    );
  }
  return box;
}

function textarea(placeholder: string) {
  const input = el("textarea", "text");
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  return input;
}

/** Unsaved input stays local to this mounted page and decision revision. */
export type EditorDraft = {
  editing: boolean;
  closing: boolean;
  choice: number | "other" | undefined;
  own: string;
  reason: string;
};

let editorId = 0;

export function editor(
  parent: HTMLElement,
  d: DecisionView,
  actions: Actions,
  draft?: EditorDraft,
) {
  const open = d.status === "open";
  const body = el("div", "editor");
  if (!open) parent.append(settled(d));
  parent.append(body);
  let editing = open;
  let choice = initialChoice(d);
  const own = textarea("Answer in your own words");
  const reason = textarea("Reason for the agent (optional)");
  if (draft) {
    own.value = draft.own;
    reason.value = draft.reason;
    choice = typeof draft.choice === "number" ? d.options[draft.choice] : draft.choice;
  }
  const options = el("div", "options");
  options.setAttribute("role", "radiogroup");
  options.setAttribute("aria-label", "Answer");
  const send = button(open ? "Send" : "Send change", () => sendChoice(true), "primary");
  const footer = el("div", "footer");
  const closing = el("div", "closing");
  closing.hidden = true;
  const close = () => actions.answer(d, closeAnswer(reason.value));
  const cancelClose = () => {
    closing.hidden = true;
    footer.hidden = false;
  };
  const closeActions = el("div", "actions");
  closeActions.append(button("Close", close, "primary"), button("Cancel", cancelClose));
  closing.append(
    el("div", "sub", "The agent will be told not to wait for an answer."),
    reason,
    closeActions,
  );

  function sendChoice(explicit: boolean) {
    if (!editing || !closing.hidden) return;
    const input = answerFor(choice, own.value, explicit);
    if (input) actions.answer(d, input);
  }
  function sync() {
    own.hidden = choice !== "other";
    send.disabled = !answerFor(choice, own.value, true);
  }
  own.oninput = sync;
  const group = `decide-choice-${++editorId}`;
  const radios: HTMLInputElement[] = [];
  const choices = [...d.options, "other" as const];
  function select(value: Choice) {
    if (!editing || !value) return;
    cancelClose();
    choice = value;
    const radio = radios[choices.indexOf(value)];
    radio.checked = true;
    sync();
    if (choice === "other") own.focus();
    else radio.focus();
  }
  for (const [index, option] of choices.entries()) {
    const row = el("label", "option");
    const radio = el("input", "radio");
    radio.type = "radio";
    radio.name = group;
    radio.checked = option === choice;
    radio.onchange = () => select(option);
    radios.push(radio);
    const copy = el("span", "option-copy");
    const label = linked("span", "option-label", option === "other" ? "Something else" : option.label);
    copy.append(label);
    if (option !== "other") {
      if (option.recommended) label.append(el("span", "rec", "Recommended"));
      if (d.answer?.optionId === option.id) label.append(el("span", "sub", "Current answer"));
      const detail = linked("span", "sub", option.detail ?? "");
      if (option.irreversible) detail.append(el("span", "warning", " Can't be undone."));
      if (option.startsSession) detail.append(" Starts a new session.");
      if (detail.textContent) copy.append(detail);
    }
    row.append(radio, copy, el("span", "key", option === "other" ? "r" : String(index + 1)));
    options.append(row);
  }
  options.append(own);
  function askClose() {
    if (!open) return;
    closing.hidden = false;
    footer.hidden = true;
    reason.focus();
  }
  function cancelChange() {
    editing = false;
    body.replaceChildren();
    const action = settledAction(d);
    if (action === "change") body.append(button("Change answer", edit));
    else if (action) {
      body.append(
        button("Open that session", () => {
          if (actions.active()) actions.host.ui.openPanel("decide", action);
        }),
      );
    }
  }
  function edit() {
    editing = true;
    body.replaceChildren();
    if (!open) body.append(linked("div", "notice", changeNotice(d)));
    body.append(options, footer, closing);
    sync();
    if (!open) radios[0]?.focus();
  }
  footer.append(
    send,
    open
      ? button("Close without answering", askClose, "link")
      : button("Cancel", cancelChange, "link"),
  );
  if (open || draft?.editing) edit();
  else cancelChange();
  if (draft?.closing) {
    closing.hidden = false;
    footer.hidden = true;
  }
  return {
    draft: (): EditorDraft => ({
      editing,
      closing: !closing.hidden,
      choice: choice && choice !== "other" ? d.options.indexOf(choice) : choice,
      own: own.value,
      reason: reason.value,
    }),
    select: (index: number | "other") => select(index === "other" ? "other" : d.options[index]),
    askClose,
    send(target: EventTarget | null) {
      if (target === reason && !closing.hidden) close();
      else sendChoice(false);
    },
    handlesEnter: (target: EventTarget | null) => target === send,
    cancel() {
      if (!closing.hidden) cancelClose();
      else if (!open && editing) cancelChange();
      else return false;
      return true;
    },
  };
}
