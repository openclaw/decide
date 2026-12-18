import type { OpenClawPluginServiceV2 } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import type { Decision } from "./types.js";

const RETRY_MS = 30_000;

export function createUndoService({ decisions }: { decisions: DecisionsApi }): OpenClawPluginServiceV2 {
  let stop: (() => void) | undefined;
  return {
    id: "decide-undo",
    apiVersion: 2,
    async start({ logger, scheduler }) {
      stop?.();
      const timers = new Map<string, { opId: string; cancel: () => void }>();
      function track({ id, pending }: Decision) {
        const timer = timers.get(id);
        if (timer && timer.opId === pending?.opId) return;
        timer?.cancel();
        timers.delete(id);
        if (!pending || scheduler.signal.aborted) return;
        const { opId, commitAt } = pending;
        function schedule(atMs: number) {
          const { cancel } = scheduler.schedule({
            id: `undo:${id}`, atMs,
            async run() {
              if (timers.get(id)?.opId !== opId || scheduler.signal.aborted) return;
              try {
                await decisions.commit(id, opId);
              } catch (error) {
                if (timers.get(id)?.opId !== opId || scheduler.signal.aborted) return;
                if (!(error instanceof DecisionConflictError)) logger.error(`Decide timer for ${id}: ${String(error)}`);
                try {
                  const current = await decisions.get(id);
                  if (current?.pending?.opId !== opId) {
                    if (timers.get(id)?.opId === opId) timers.delete(id);
                    return;
                  }
                } catch (readError) {
                  logger.error(`Decide pending check for ${id}: ${String(readError)}`);
                }
                if (timers.get(id)?.opId === opId && !scheduler.signal.aborted) schedule(scheduler.now() + RETRY_MS);
              }
            },
          });
          timers.set(id, { opId, cancel });
        }
        schedule(commitAt);
      }

      // A live change wins over a pending snapshot still being read from storage.
      let changedDuringStart: Set<string> | undefined = new Set();
      const unsubscribe = decisions.onChange(({ decision }) => {
        changedDuringStart?.add(decision.id);
        track(decision);
      });
      const dispose = () => {
        unsubscribe();
        for (const timer of timers.values()) timer.cancel();
        timers.clear();
        stop = undefined;
      };
      stop = dispose;
      try {
        const pending = await decisions.list({ status: ["pending"] });
        if (stop !== dispose) return;
        for (const d of pending) if (!changedDuringStart.has(d.id)) track(d);
        changedDuringStart = undefined;
      } catch (error) {
        if (stop === dispose) dispose();
        throw error;
      }
    },
    async stop({ scheduler }) {
      stop?.();
      await scheduler.stop();
    },
  };
}
