import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { cardState } from "../view-model/card.js";
import { button, el, linked } from "./dom.js";
import { editor } from "./editor.js";
import { quickChoices } from "./panel.js";
import { mountSurface, type Actions, type Content } from "./surface.js";

function card(root: HTMLElement, actions: Actions): Content {
  const body = el("article", "card");
  root.append(body);
  let revision: number | undefined;
  let receipt: HTMLDetailsElement | undefined;
  return {
    render({ open, pending, done }) {
      const d = open[0] ?? pending[0] ?? done[0];
      if (revision === d.revision) return;
      revision = d.revision;
      const state = cardState(d);
      const question = linked("h3", "title", d.title);
      const context = linked("p", "context", d.context);
      if (state.kind === "receipt") {
        receipt ??= el("details", "receipt");
        receipt.replaceChildren(linked("summary", "line", state.line), question, context);
        editor(receipt, d, actions);
        body.replaceChildren(receipt);
        return;
      }
      receipt = undefined;
      body.replaceChildren(question);
      if (state.kind === "pending") return; // mountSurface owns the live Undo strip.
      const controls = el("div", "quick");
      body.append(context, controls);
      function edit(choice: number | "other" | "close") {
        controls.replaceChildren();
        const form = editor(controls, d, actions);
        if (choice === "close") form.askClose();
        else form.select(choice);
      }
      const links = el("div", "actions");
      links.append(
        button("Answer in my own words", () => edit("other"), "link"),
        button("Close without answering", () => edit("close"), "link"),
      );
      controls.append(quickChoices(d, actions.answer, edit, true), links);
    },
  };
}

type InlineView = Parameters<ControlUiHost["ui"]["registerInlineView"]>[0];
export const mountCard: InlineView["mount"] = (container, context) => {
  const { payload, sessionKey, agentId, toolCallId } = context.props;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      typeof payload.id !== "string" || !/^D-\d+$/.test(payload.id)) {
    throw new Error("Invalid decision reference.");
  }
  const view = mountSurface(container, context, card, sessionKey, {
    id: payload.id, source: { sessionKey, agentId, toolCallId },
  });
  return { ...view, update: (next) => view.update(next.presented) };
};
