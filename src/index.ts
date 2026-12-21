import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { agentTools, createAgentHandlers, registerAgentTools } from "./agent-tools.js";
import { contract } from "./contract.js";
import { createDecisions } from "./decisions.js";
import { createDelivery } from "./delivery.js";
import { registerGatewayMethods } from "./gateway-methods.js";
import { decisionCard, decisionReceipt, humanScope } from "./protocol.js";
import { registerPromptHook } from "./prompt-hook.js";
import { createUndoService } from "./undo-service.js";

const entry = defineFeaturePlugin({
  contract,
  name: "Decide",
  description: "A decision inbox: agents ask, you decide, answers go back to the right session.",
  setup(api, events) {
    const decisions = createDecisions(api);
    let revision = 0;
    decisions.onChange(({ decision }) => {
      revision += 1;
      events.emit("changed", { revision, sessionKey: decision.source.sessionKey });
    });
    api.session.controls.registerControlUiDescriptor({
      ...decisionCard, surface: "inline", label: "Decision", requiredScopes: [humanScope],
    });
    api.session.controls.registerControlUiDescriptor({
      ...decisionReceipt, surface: "inline", label: "Decision receipt", requiredScopes: [humanScope],
    });
    registerGatewayMethods(api, { decisions });
    api.registerService(createUndoService({ decisions }));
    const delivery = createDelivery(api, { decisions });
    api.registerService(delivery.service);
    registerPromptHook(api, { decisions, delivery });
    const handlers = createAgentHandlers({ decisions, delivery });
    registerAgentTools(api, handlers);
    return handlers;
  },
});

// The manifest builder reads static metadata, not the runtime factory.
const metadata = getToolPluginMetadata(entry)!;
for (const tool of Object.values(agentTools)) {
  metadata.tools.push({ ...tool, parameters: { ...tool.parameters }, outputSchema: { ...tool.outputSchema } });
}
export default entry;
