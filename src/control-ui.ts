import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { contract } from "./contract.js";
import { mountPage } from "./ui/page.js";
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
    host.ui.registerPanel({ id: "decide", label: "Decide", icon: "inbox", mount: mountPanel });
  },
});
