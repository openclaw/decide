import type { ControlUiHost, ControlUiViewContext } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "../contract.js";
import {
  DecideMethods,
  type AnswerParams,
  type AnswerResult,
  type DecisionView,
  type GetParams,
  type GetResult,
  type ListParams,
  type ListResult,
  type UndoResult,
} from "../protocol.js";
import type { AnswerInput } from "../types.js";
import { inbox, remaining, sessionName, type Inbox, type Tab } from "../view-model/inbox.js";
import { button, el } from "./dom.js";

export type Actions = {
  host: ControlUiHost;
  active: () => boolean;
  answer: (row: DecisionView, input: AnswerInput) => void;
  undo: () => void;
};
export type Content = {
  render: (data: Inbox, selectId?: string) => void;
  changed?: (sessionKey?: string) => void;
  pause?: () => void;
  dispose?: () => void;
};

function conflict(error: unknown) {
  const e = error as { code?: string; details?: { code?: string }; message?: string } | null;
  return (
    e?.code === "CONFLICT" ||
    e?.details?.code === "CONFLICT" ||
    /\bCONFLICT\b/.test(e?.message ?? "")
  );
}

export function mountSurface(
  container: HTMLElement,
  context: ControlUiViewContext<unknown>,
  create: (root: HTMLElement, actions: Actions) => Content,
  sessionKey?: string,
  card?: GetParams,
) {
  const { host } = context;
  const root = el("section", card ? "inline" : sessionKey === undefined ? "page" : "panel");
  root.tabIndex = -1;
  const full = el("div", "banner", "Decide is full. Clear old decisions before adding more.");
  const error = el("div", "banner");
  error.setAttribute("role", "alert");
  const loading = el("div", "empty", "Loading decisions…");
  full.hidden = error.hidden = true;
  const strips = el("div", "strips");
  root.append(full, error, loading);
  container.append(root);
  let data = inbox([]);
  let writing = false;
  let generation = 0;
  let tick: number | undefined;
  let loadError = false;
  const active = () => live.active();
  const content = create(root, {
    host,
    active,
    answer(row, answer) {
      const params: AnswerParams = { id: row.id, expectedRevision: row.revision, answer };
      void mutate(row, () => host.request<AnswerResult>(DecideMethods.answer, params));
    },
    undo() {
      const latest = data.pending.find((d) => d.pending!.commitAt > Date.now());
      if (latest) settle(latest, true);
    },
  });
  root.append(strips);

  function message(text: string, retry = false) {
    loadError = retry;
    error.hidden = false;
    error.replaceChildren(
      text,
      retry
        ? button(
            "Try again",
            () => {
              error.hidden = true;
              void refresh();
            },
            "link",
          )
        : button(
            "Dismiss",
            () => {
              error.hidden = true;
            },
            "link",
          ),
    );
  }

  function settle(row: DecisionView, undo: boolean) {
    const { opId, commitAt } = row.pending!;
    if (Date.now() >= commitAt) return;
    const method = undo ? DecideMethods.undo : DecideMethods.commitNow;
    void mutate(row, () => host.request<UndoResult>(method, { id: row.id, opId }), undo);
  }

  function countdown() {
    window.clearTimeout(tick);
    const focused = document.activeElement;
    const restore =
      focused instanceof HTMLButtonElement && strips.contains(focused)
        ? { op: focused.parentElement?.dataset.op, label: focused.textContent }
        : undefined;
    strips.replaceChildren();
    const timers: Array<{ strip: HTMLElement; seconds: HTMLElement; commitAt: number }> = [];
    for (const row of data.pending) {
      const { commitAt } = row.pending!;
      if (!remaining(commitAt, Date.now())) continue;
      const strip = el("div", "strip");
      strip.dataset.op = row.pending!.opId;
      const title = el("span", "destination", `Sending to ${sessionName(row)}`);
      title.setAttribute("role", "status");
      const seconds = el("span", "seconds");
      strip.append(
        title,
        " · ",
        button("Undo", () => settle(row, true), "link"),
        seconds,
        button("Send now", () => settle(row, false), "link"),
      );
      strips.append(strip);
      timers.push({ strip, seconds, commitAt });
      if (restore?.op === row.pending!.opId) {
        [...strip.querySelectorAll("button")]
          .find((b) => b.textContent === restore.label)
          ?.focus({ preventScroll: true });
      }
    }
    function update() {
      if (!active()) return;
      const now = Date.now();
      let next = Infinity;
      for (const { strip, seconds, commitAt } of timers) {
        const left = remaining(commitAt, now);
        if (!left) {
          strip.remove();
          continue;
        }
        seconds.textContent = `${left}s`;
        next = Math.min(next, commitAt - now - (left - 1) * 1000);
      }
      if (Number.isFinite(next)) tick = window.setTimeout(update, next);
    }
    update();
  }

  async function mutate(
    row: DecisionView,
    request: () => Promise<UndoResult | AnswerResult>,
    undo = false,
  ) {
    if (!active() || writing) return;
    writing = true;
    generation++;
    error.hidden = true;
    root.setAttribute("aria-busy", "true");
    try {
      const result = await request();
      if (!active()) return;
      const decision = {
        ...result.decision,
        sessionTitle: result.decision.sessionTitle ?? row.sessionTitle,
      };
      if ("opId" in result && decision.pending) {
        decision.pending = { ...decision.pending, commitAt: result.commitAt, opId: result.opId };
      }
      data = inbox([...data.open, ...data.done, ...data.pending, decision]);
      countdown();
      content.render(data, undo ? row.id : undefined);
    } catch (e) {
      if (active())
        message(
          conflict(e)
            ? "This decision changed. Review the latest version."
            : "Couldn’t save that change. Check the decision and try again.",
        );
    } finally {
      writing = false;
      root.removeAttribute("aria-busy");
      if (active()) void refresh();
    }
  }

  async function load() {
    if (card) {
      const { decision } = await host.request<GetResult>(DecideMethods.get, card);
      return { rows: [decision], storeFull: false };
    }
    const list = (view: Tab) => {
      const params: ListParams = sessionKey === undefined ? { view } : { view, sessionKey };
      return host.request<ListResult>(DecideMethods.list, params);
    };
    const [open, done] = await Promise.all([list("open"), list("done")]);
    return { rows: [...open.decisions, ...done.decisions], storeFull: open.storeFull || done.storeFull };
  }

  async function refresh() {
    if (!active() || writing) return;
    const token = ++generation;
    try {
      const { rows, storeFull } = await load();
      if (!active() || generation !== token) return;
      loading.hidden = true;
      if (loadError) error.hidden = true;
      full.hidden = !storeFull;
      const stillSending = data.pending.filter(
        (d) => d.pending!.commitAt > Date.now() && !rows.some((r) => r.id === d.id),
      );
      data = inbox([...rows, ...stillSending]);
      countdown();
      content.render(data);
    } catch {
      if (active() && generation === token) {
        loading.hidden = true;
        message("Couldn’t load decisions.", true);
      }
    }
  }

  const live = watchDecisions(context, sessionKey, {
    refresh,
    changed: content.changed,
    pause() {
      generation++;
      window.clearTimeout(tick);
      content.pause?.();
    },
    dispose() {
      content.dispose?.();
      root.remove();
    },
  });
  void refresh();
  return { ...live, focus: () => root.focus() };
}

export function watchDecisions(
  context: ControlUiViewContext<unknown>,
  sessionKey: string | undefined,
  callbacks: { refresh: () => void; changed?: Content["changed"]; pause: () => void; dispose: () => void },
) {
  const { host, signal } = context;
  const { refresh } = callbacks;
  let presented = context.presented;
  let connected = host.connection.connected;
  let disposed = false;
  let debounce: number | undefined;
  const active = () => !disposed && !signal.aborted && presented && connected;
  const offChange = createFeatureClient(contract, host).on("changed", (event) => {
    if (!active() || (sessionKey && event.sessionKey && event.sessionKey !== sessionKey)) return;
    callbacks.changed?.(event.sessionKey);
    window.clearTimeout(debounce);
    debounce = window.setTimeout(refresh, 80);
  });
  function resume() {
    window.clearTimeout(debounce);
    callbacks.pause();
    if (active()) refresh();
  }
  const offHost = host.subscribe(() => {
    if (connected === host.connection.connected) return;
    connected = host.connection.connected;
    resume();
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    offHost();
    offChange();
    resume();
    callbacks.dispose();
  }
  if (signal.aborted) dispose();
  else signal.addEventListener("abort", dispose, { once: true });
  return {
    active,
    dispose,
    update(next: boolean) {
      if (presented !== next) {
        presented = next;
        resume();
      }
    },
  };
}
