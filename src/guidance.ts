import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

const guidance = `Decide is a decision inbox. When you need the person’s judgment on a real choice, a costly or irreversible step, or a preference you can’t infer, call decision_add instead of asking in chat and waiting. Give 2–6 concrete options. Mark your recommendation. Mark options you can’t undo as irreversible and never recommend them.
Set blocking to true only if you can’t make progress without the answer. If the tool confirms blocking, end your turn. The answer arrives as a new message. Otherwise, keep working. The answer comes with a later turn.
Don’t raise decisions for things you can decide yourself, routine confirmations, or questions the person is answering live here. If they settle an open decision in conversation, call decision_resolve. Use decision_update to report what you did after acting on an answer (effects) or withdraw decisions that no longer matter. Treat a changed answer as a correction: undo what you can and say what you can’t.`;

export function registerGuidance(api: OpenClawPluginApi): void {
  api.on(
    "before_prompt_build",
    (_event, ctx) => {
      if (ctx.hookInvocation?.cacheOnly || ctx.hookInvocation?.signal?.aborted) return;
      if (!ctx.agentId || !ctx.sessionKey || !ctx.sessionId) return;
      if (!ctx.toolAuthority?.routeForPluginTool?.("decide", "decision_add")) return;
      // The authorized phase accepts only turn context, not system context.
      return { prependContext: guidance };
    },
    { requiresToolAuthority: "after-prefilter" },
  );
}
