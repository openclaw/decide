import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { DecideMethods, type ReceiptItem } from "../protocol.js";
import { el, linked } from "./dom.js";
import { watchDecisions } from "./surface.js";

type NoticeView = Parameters<ControlUiHost["ui"]["registerNoticeView"]>[0];
export const mountReceipt: NoticeView["mount"] = (container, context) => {
  const { sessionKey, agentId, data } = context.props;
  const root = el("section", "inline", "Loading answers…");
  container.append(root);
  let generation = 0;
  async function refresh() {
    if (!live.active()) return;
    const token = ++generation;
    try {
      const rows = await context.host.request<ReceiptItem[]>(DecideMethods.receipt, {
        sessionKey, agentId, members: data.members,
      });
      if (!live.active() || token !== generation) return;
      root.replaceChildren(...rows.map(({ id, title, answer, effects }) => {
        const item = el("article", "quick");
        item.append(el("strong", "question", `${id} · ${title}`), linked("div", "answer", answer));
        for (const effect of effects) item.append(linked("div", "effect", `Agent reported: ${effect}`));
        return item;
      }));
    } catch {
      if (live.active() && token === generation) root.textContent = "Couldn’t load these answers.";
    }
  }
  const live = watchDecisions(context, sessionKey, {
    refresh,
    pause() { generation++; root.replaceChildren(); },
    dispose: () => root.remove(),
  });
  void refresh();
  return { dispose: live.dispose, update: (next) => live.update(next.presented) };
};
