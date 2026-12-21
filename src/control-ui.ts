import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { contract } from "./contract.js";
import { decisionCard, decisionReceipt } from "./protocol.js";
import { mountBadge } from "./ui/badge.js";
import { mountCard } from "./ui/card.js";
import { mountPage } from "./ui/page.js";
import { mountReceipt } from "./ui/receipt.js";
import { mountPanel } from "./ui/panel.js";
import "./control-ui.css";

export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({
      id: "decide",
      label: "Decide",
      page: { id: "decide" },
      icon: "inbox",
    });
    host.ui.registerPage({ id: "decide", label: "Decide", mount: mountPage });
    host.ui.registerInlineView({ ...decisionCard, mount: mountCard });
    host.ui.registerNoticeView({ ...decisionReceipt, mount: mountReceipt });
    host.ui.registerPanel({ id: "decide", label: "Decide", icon: "inbox", mount: mountPanel });
    host.ui.registerAccessory({ id: "open-decisions", placement: "session-header", mount: mountBadge });
  },
});
