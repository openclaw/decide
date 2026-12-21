import type { ControlUiPanel } from "openclaw/plugin-sdk/control-ui";
import type { DecisionView } from "../protocol.js";
import { pageTarget } from "../view-model/location.js";
import { knowledgeStatus, summary } from "../view-model/inbox.js";
import { el, button } from "./dom.js";
import { mountSurface, type Actions, type Content } from "./surface.js";

export function quickChoices(
  d: DecisionView,
  answer: Actions["answer"],
  confirm: (index: number) => void,
  detailed = false,
) {
  const choices = el("div", "quick-choices");
  for (const [index, o] of d.options.entries()) {
    const option = button(o.label, () =>
      o.irreversible ? confirm(index) : answer(d, { kind: "option", optionId: o.id }),
    );
    if (o.recommended) {
      option.classList.add("decide-recommended");
      if (detailed) option.append(el("span", "rec", "Recommended"));
    }
    if (detailed && o.detail) option.append(el("span", "sub", o.detail));
    if (detailed && o.irreversible) option.append(el("span", "warning", " Can't be undone."));
    if (o.startsSession) option.append(el("span", "sub", "Starts a new session."));
    choices.append(option);
  }
  return choices;
}

function panel(root: HTMLElement, { host, answer }: Actions): Content {
  const list = el("div", "panel-list");
  const decided = el("details", "decided");
  root.append(list);
  function open(d: DecisionView) {
    host.navigation.openPage(
      pageTarget({ view: d.status === "open" ? "open" : "done", decision: d.id }),
    );
  }
  return {
    render(data) {
      const scroll = list.scrollTop;
      list.replaceChildren(el("h2", "panel-heading", "Decisions"));
      if (!data.open.length) list.append(el("div", "sub", "Nothing waiting on you here."));
      for (const d of data.open) {
        const card = el("section", "quick");
        card.append(button(d.title, () => open(d), "question"));
        if (d.blocking) card.append(el("div", "waiting", "Agent is waiting"));
        const choices = quickChoices(d, answer, () => open(d));
        choices.append(button("Something else…", () => open(d)));
        card.append(choices);
        list.append(card);
      }
      if (data.done.length) {
        decided.replaceChildren(el("summary", "sub", `${data.done.length} decided`));
        for (const d of data.done) {
          const item = button(d.title, () => open(d), "past");
          item.append(el("span", "sub", `→ ${summary(d)}${knowledgeStatus(d)}`));
          decided.append(item);
        }
        list.append(decided);
      }
      list.scrollTop = scroll;
    },
  };
}

export const mountPanel: ControlUiPanel["mount"] = (container, context) => {
  let props = context.props;
  let view = mountSurface(container, context, panel, props.sessionKey);
  return {
    update(next) {
      if (props.sessionKey !== next.props.sessionKey || props.agentId !== next.props.agentId) {
        view.dispose();
        props = next.props;
        view = mountSurface(container, next, panel, props.sessionKey);
      } else view.update(next.presented);
    },
    focus: () => view.focus(),
    dispose: () => view.dispose(),
  };
};
