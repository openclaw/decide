import type { ControlUiPage } from "openclaw/plugin-sdk/control-ui";
import type { DecisionView } from "../protocol.js";
import {
  age,
  inbox,
  sections,
  selectedRow,
  sessionName,
  shortcut,
  shortcuts,
  type Inbox,
  type Tab,
} from "../view-model/inbox.js";
import { conversation } from "./conversation.js";
import { button, el } from "./dom.js";
import { editor } from "./editor.js";
import { mountSurface, type Actions, type Content } from "./surface.js";

const preference = "decide.conversation";
function preferred() {
  try {
    return localStorage.getItem(preference);
  } catch {
    return null;
  }
}

function page(
  root: HTMLElement,
  actions: Actions,
  initialId?: string,
): Content & { navigate: (id?: string) => void } {
  let data = inbox([]);
  let tab: Tab = "open";
  let target = initialId;
  let current: DecisionView | undefined;
  let form: ReturnType<typeof editor> | undefined;
  let remembered = preferred();
  let wide = root.clientWidth >= 1020;
  let mobile = root.clientWidth < 640;
  let showList = !initialId;
  const bar = el("div", "bar");
  const tabs = el("div", "tabs");
  const open = button("Open", () => changeTab("open"), "tab");
  const done = button("Done", () => changeTab("done"), "tab");
  tabs.append(open, done);
  const keys = el("dialog", "shortcuts");
  keys.setAttribute("aria-label", "Keyboard shortcuts");
  keys.append(
    el("strong", "heading", "Keyboard shortcuts"),
    button("×", () => keys.close(), "link"),
  );
  for (const [key, description] of Object.entries(shortcuts)) {
    keys.append(el("kbd", "key", key), el("span", "description", description));
  }
  const help = button("?", () => keys.showModal(), "link");
  help.setAttribute("aria-label", "Keyboard shortcuts");
  bar.append(tabs, help);
  const frame = el("div", "frame");
  const list = el("nav", "list");
  list.setAttribute("aria-label", "Decisions");
  const rowButtons = new Map<string, HTMLButtonElement>();
  let renderedTab: Tab | undefined;
  const detail = el("div", "detail");
  frame.append(list, detail);
  bar.hidden = frame.hidden = true;
  root.append(bar, frame, keys);
  const transcript = conversation(frame, actions, toggle);
  const toggleButton = button("", toggle, "link");
  const source = el("span", "sub");
  const back = button(
    "‹ Decisions",
    () => {
      showList = true;
      layout();
    },
    "link",
  );
  const visible = () => (remembered === null ? wide : remembered === "open");
  const overlay = () => !wide && visible() && !!current && !(mobile && showList);

  function layout(reselect = false) {
    wide = root.clientWidth >= 1020;
    mobile = root.clientWidth < 640;
    const listOnly = mobile && showList && data[tab].length > 0;
    list.hidden = mobile && !listOnly;
    detail.hidden = listOnly;
    back.hidden = !mobile;
    const show = visible() && current && !listOnly;
    detail.inert = overlay();
    frame.classList.toggle("decide-expanded", !!show && wide);
    toggleButton.textContent = visible() ? "Hide conversation" : "Show conversation";
    toggleButton.setAttribute("aria-expanded", String(!!show));
    transcript.show(show ? current : undefined, reselect);
  }
  function toggle() {
    remembered = visible() ? "closed" : "open";
    try {
      localStorage.setItem(preference, remembered);
    } catch {
      /* Storage is optional. */
    }
    layout();
    if (!visible()) toggleButton.focus({ preventScroll: true });
  }
  const resize = new ResizeObserver(() => {
    if (!actions.active() || !root.clientWidth) return;
    layout();
  });
  resize.observe(root);

  function changeTab(next: Tab) {
    showList = true;
    if (next !== tab) {
      tab = next;
      list.scrollTop = 0;
    }
    render(data);
  }
  function select(d: DecisionView) {
    showList = false;
    render(data, d.id, true);
    root.focus({ preventScroll: true });
  }
  function render(next: Inbox, selectId?: string, reselect = false) {
    bar.hidden = frame.hidden = false;
    const previous = data;
    data = next;
    const id = selectId ?? target;
    target = undefined;
    if (id) {
      tab = data.done.some((d) => d.id === id) ? "done" : "open";
      showList = false;
    }
    const d = selectedRow(data[tab], id ?? current?.id, previous[tab]);
    const switched = d?.id !== current?.id;
    const changed =
      switched || d?.revision !== current?.revision || !detail.childElementCount || !d;
    if (current) rowButtons.get(current.id)?.removeAttribute("aria-current");
    current = d;
    open.replaceChildren("Open ", el("span", "count", String(data.open.length)));
    open.setAttribute("aria-pressed", String(tab === "open"));
    done.setAttribute("aria-pressed", String(tab === "done"));
    if (previous !== next || renderedTab !== tab) {
      renderedTab = tab;
      rowButtons.clear();
      const top = list.scrollTop;
      const rows = document.createDocumentFragment();
      for (const section of sections(data, tab)) {
        rows.append(el("div", "caption", section.title));
        for (const item of section.rows) {
          const row = button("", () => select(item), "row");
          row.append(
            el("span", "row-title", item.title),
            el("span", "sub", `${sessionName(item)} · ${age(item.createdAt)}`),
          );
          rowButtons.set(item.id, row);
          rows.append(row);
        }
      }
      list.replaceChildren(rows);
      list.scrollTop = top;
    }
    const selected = d && rowButtons.get(d.id);
    selected?.setAttribute("aria-current", "true");
    if (changed) {
      const scroll = switched ? 0 : detail.scrollTop;
      form = undefined;
      detail.replaceChildren();
      if (d) {
        const article = el("article", "article");
        const header = el("div", "meta");
        header.append(source, toggleButton);
        article.append(back, header, el("h2", "title", d.title), el("p", "context", d.context));
        form = editor(article, d, (input) => actions.answer(d, input));
        detail.append(article);
      } else
        detail.append(
          el("div", "empty", tab === "open" ? "You're all caught up." : "Nothing decided yet."),
        );
      detail.scrollTop = scroll;
    }
    if (d) source.textContent = `${sessionName(d)} · ${age(d.createdAt)}`;
    layout(reselect);
    if (switched || id) selected?.scrollIntoView({ block: "nearest" });
  }

  function onKey(event: KeyboardEvent) {
    if (!actions.active() || event.defaultPrevented || event.isComposing || event.altKey) return;
    const origin = event.target;
    if (!(origin instanceof HTMLElement) || (origin !== document.body && !root.contains(origin)))
      return;
    if (keys.open) {
      if (event.key === "?") {
        event.preventDefault();
        keys.close();
      }
      return;
    }
    const typing = origin instanceof HTMLTextAreaElement || origin.isContentEditable;
    const key = shortcut(event.key, typing, event.metaKey || event.ctrlKey);
    if (
      key === undefined ||
      (key === "Enter" && origin instanceof HTMLButtonElement && !form?.handlesEnter(origin))
    )
      return;
    event.preventDefault();
    if (event.repeat && key !== "j" && key !== "k") return;
    if (key === "?") return keys.showModal();
    if (key === "u") return actions.undo();
    if (key === "Escape") {
      if (overlay()) return toggle();
      if (form?.cancel()) return;
      if (typing) origin.blur();
      else if (mobile) {
        showList = true;
        layout();
      }
      return;
    }
    if (!current) return;
    if (key === "j" || key === "k") {
      const row = data[tab][data[tab].indexOf(current) + (key === "j" ? 1 : -1)];
      if (row) select(row);
      return;
    }
    if (key === "c") {
      showList = false;
      toggle();
      return;
    }
    if (overlay() || detail.hidden) return;
    if (typeof key === "number") form?.select(key);
    if (key === "r") form?.select("other");
    if (key === "x") form?.askClose();
    if (key === "Enter" || key === "submitText") form?.send(origin);
  }
  document.addEventListener("keydown", onKey);
  return {
    render,
    changed: transcript.changed,
    navigate(id) {
      target = id;
      if (!frame.hidden && actions.active()) render(data);
    },
    pause() {
      transcript.pause();
      keys.close();
    },
    dispose() {
      resize.disconnect();
      document.removeEventListener("keydown", onKey);
    },
  };
}

export const mountPage: ControlUiPage["mount"] = (container, context) => {
  let id = context.props.decision;
  let content: ReturnType<typeof page>;
  const view = mountSurface(
    container,
    context,
    (root, actions) => (content = page(root, actions, id)),
  );
  return {
    ...view,
    update(next) {
      view.update(next.presented);
      if (id !== next.props.decision) {
        id = next.props.decision;
        content.navigate(id);
      }
    },
  };
};
