import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { createAgentHandlers } from "./agent-tools.js";
import { contract } from "./contract.js";
import { createDecisions } from "./decisions.js";
import { createDelivery } from "./delivery.js";
import { registerGatewayMethods } from "./gateway-methods.js";
import { registerGuidance } from "./guidance.js";
import { registerPromptHook } from "./prompt-hook.js";
import { createUndoService } from "./undo-service.js";

export default defineFeaturePlugin({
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
    registerGatewayMethods(api, { decisions });
    api.registerService(createUndoService({ decisions }));
    const delivery = createDelivery(api, { decisions });
    api.registerService(delivery.service);
    registerPromptHook(api, { decisions, delivery });
    registerGuidance(api);
    return createAgentHandlers({ decisions, delivery });
  },
});
