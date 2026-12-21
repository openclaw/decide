import {
  DecideMethods,
  type DecisionView,
  type TranscriptItem,
  type TranscriptParams,
  type TranscriptResult,
} from "../protocol.js";
import { anchorIndex, anchorScroll, sessionName } from "../view-model/inbox.js";
import { button, el, linked } from "./dom.js";
import type { Actions } from "./surface.js";

function message(item: TranscriptItem, current: boolean) {
  if (item.kind === "decision") {
    const block = el("div", "asked");
    if (current) block.classList.add("decide-anchor");
    block.append(
      el("div", "caption", current ? "Agent asked · this decision" : "Agent asked"),
      item.title,
    );
    return block;
  }
  if (item.kind === "gap") return el("div", "gap", "…");
  if (item.kind === "delivery") {
    const note = el("div", "delivery");
    const lines = item.text.split("\n").slice(1);
    if (lines.at(-1) === "Report what you did with decision_update.") lines.pop();
    note.append(el("div", "caption", "Sent to the agent"));
    for (const line of lines) note.append(linked("div", "delivery-line", line.replace(/^- /, "")));
    return note;
  }
  const text = linked("div", item.kind, item.text);
  text.setAttribute("aria-label", item.kind === "user" ? "You" : "Agent");
  return text;
}

export function conversation(frame: HTMLElement, actions: Actions, hide: () => void) {
  const aside = el("aside", "conversation");
  aside.setAttribute("aria-label", "Conversation");
  const head = el("div", "conversation-head");
  const title = el("div", "conversation-title");
  const source = el("span", "sub");
  title.append(el("strong", "heading", "Conversation"), source);
  const close = button("×", hide, "link");
  close.setAttribute("aria-label", "Hide conversation");
  head.append(title, close);
  const body = el("div", "excerpt");
  body.tabIndex = 0;
  const foot = el("div", "conversation-foot");
  let current: DecisionView | undefined;
  let generation = 0;
  let dirty = true;
  let positioned = false;
  const scrollByDecision = new Map<string, number>();
  const label = el("span", "sub", "Read-only");
  // Pin the fallback above the scrolling excerpt, beside its session link.
  function earlier(missing: boolean) {
    label.textContent = missing ? "Asked earlier than this excerpt." : "Read-only";
    if (missing) body.before(foot);
    else body.after(foot);
  }
  foot.append(
    label,
    button(
      "Open the session",
      () => {
        if (!current || !actions.active()) return;
        const { sessionKey, agentId } = current.source;
        actions.host.ui.openPanel("decide", { sessionKey, agentId });
      },
      "link",
    ),
  );
  aside.append(head, body, foot);
  aside.hidden = true;
  frame.append(aside);

  async function load(d: DecisionView) {
    const token = ++generation;
    dirty = false;
    const { agentId, sessionKey, toolCallId } = d.source;
    const params: TranscriptParams = { agentId, sessionKey, anchorToolCallId: toolCallId };
    try {
      const result = await actions.host.request<TranscriptResult>(DecideMethods.transcript, params);
      if (token !== generation || !actions.active()) return;
      source.textContent = result.sessionTitle?.trim() || sessionName(d);
      const index = anchorIndex(result, toolCallId);
      earlier(index < 0);
      const scroll = body.scrollTop;
      const messages = el("div", "messages");
      const entries = result.items.map((item, i) => message(item, index === i));
      messages.append(...entries);
      body.replaceChildren(messages);
      const initial =
        index < 0
          ? body.scrollHeight
          : anchorScroll(entries[index].offsetTop, body.clientHeight, body.scrollHeight);
      body.scrollTop = positioned ? scroll : (scrollByDecision.get(d.id) ?? initial);
      positioned = true;
    } catch {
      if (token !== generation || !actions.active()) return;
      body.replaceChildren(el("p", "sub", "Couldn’t load this conversation."));
      earlier(false);
      positioned = false;
    }
  }
  return {
    show(d?: DecisionView, reselect = false) {
      if (current?.id !== d?.id || reselect) {
        if (current && positioned) scrollByDecision.set(current.id, body.scrollTop);
        if (reselect && d && d.id === current?.id) scrollByDecision.delete(d.id);
        generation++;
        dirty = true;
        earlier(false);
        positioned = false;
        body.replaceChildren(el("div", "sub", "Loading conversation…"));
      }
      current = d;
      aside.hidden = !d;
      if (!d || !dirty || !actions.active()) return;
      source.textContent = sessionName(d);
      void load(d);
    },
    changed(session?: string) {
      if (!session || session === current?.source.sessionKey) dirty = true;
    },
    pause() {
      generation++;
      dirty = true;
    },
  };
}
