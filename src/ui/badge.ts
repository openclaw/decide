import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { DecideMethods, type ListResult } from "../protocol.js";
import { sessionBadge } from "../view-model/inbox.js";
import { button } from "./dom.js";
import { watchDecisions } from "./surface.js";

export const mountBadge: ControlUiAccessory["mount"] = (container, context) => {
  const { host, props } = context;
  const { sessionKey, agentId } = props;
  if (!sessionKey || !agentId) return;
  const badge = button("", () => {
    if (live.active()) host.ui.openPanel("decide", { sessionKey, agentId });
  }, "session-badge");
  let generation = 0;
  async function refresh() {
    if (!live.active()) return;
    const token = ++generation;
    if (!host.connection.canAdmin) return badge.remove();
    try {
      const { decisions } = await host.request<ListResult>(DecideMethods.list, { view: "open", sessionKey });
      if (!live.active() || token !== generation) return;
      const model = sessionBadge(decisions, props);
      if (!model) return badge.remove();
      badge.textContent = model.label;
      badge.setAttribute("aria-label", model.ariaLabel);
      badge.toggleAttribute("data-blocking", model.blocking > 0);
      if (!badge.parentNode) container.append(badge);
    } catch {
      if (live.active() && token === generation) badge.remove();
    }
  }
  const live = watchDecisions(context, sessionKey, {
    refresh,
    pause() { generation++; badge.remove(); },
    dispose: () => badge.remove(),
  });
  void refresh();
  return { dispose: live.dispose, update: (next) => live.update(next.presented) };
};
