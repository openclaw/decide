import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { contract } from "./contract.js";
import "./control-ui.css";

export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({ id: "decide", label: "Decide", page: { id: "decide" }, icon: "inbox" });
    host.ui.registerPage({
      id: "decide",
      label: "Decide",
      mount(container) {
        const section = document.createElement("section");
        section.className = "decide-page";
        section.textContent = "Decide is being built.";
        container.append(section);
        return { dispose: () => section.remove() };
      },
    });
  },
});
