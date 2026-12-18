import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import type { Decision } from "./types.js";

type Schedule = (callback: () => Promise<void>, delay: number) => () => void;
const scheduleTimeout: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
};

export function createUndoService({
  decisions,
  now = Date.now,
  schedule = scheduleTimeout,
}: {
  decisions: DecisionsApi;
  now?: () => number;
  schedule?: Schedule;
}): OpenClawPluginService {
  let stop: (() => void) | undefined;
  return {
    id: "decide-undo",
    async start({ logger }) {
      stop?.();
      const timers = new Map<string, { opId: string; cancel: () => void }>();
      function track({ id, pending }: Decision) {
        const timer = timers.get(id);
        if (timer && timer.opId === pending?.opId) return;
        timer?.cancel();
        timers.delete(id);
        if (!pending) return;
        const { opId, commitAt } = pending;
        const cancel = schedule(
          async () => {
            if (timers.get(id)?.opId !== opId) return;
            timers.delete(id);
            try {
              await decisions.commit(id, opId);
            } catch (error) {
              if (!(error instanceof DecisionConflictError))
                logger.error(`Decide timer for ${id}: ${String(error)}`);
            }
          },
          Math.max(0, commitAt - now()),
        );
        timers.set(id, { opId, cancel });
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
        await decisions.commitOverdue(now());
        if (stop !== dispose) return;
        const pending = await decisions.list({ status: ["pending"] });
        if (stop !== dispose) return;
        for (const d of pending) if (!changedDuringStart.has(d.id)) track(d);
        changedDuringStart = undefined;
      } catch (error) {
        if (stop === dispose) dispose();
        throw error;
      }
    },
    stop() {
      stop?.();
    },
  };
}
