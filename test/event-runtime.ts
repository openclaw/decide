import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createDelivery } from "../src/delivery.js";
import { createDecisionsWithStore } from "../src/decisions.js";
import { caller, fixture } from "./core-fixtures.js";
import { scheduled } from "./scheduler.js";

type Options = Parameters<OpenClawPluginApi["runtime"]["system"]["enqueueSessionEvent"]>[1];
type Notice = Parameters<OpenClawPluginApi["runtime"]["system"]["postSessionNotice"]>[0];
type Outcome = { status: "completed" | "cancelled" | "failed"; executionStarted: boolean; previouslyCommitted?: true; error?: string };
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

export function events(capacity?: number) {
  const f = fixture(capacity);
  const sessions = new Map([[caller.sessionKey, caller.sessionId]]);
  const recorded = new Set<string>();
  const pending = new Set<string>();
  const target = Object.freeze({});
  const notices: Notice[] = [];
  const warnings: string[] = [];
  const calls: Array<{
    text: string; options: Options;
    accept: () => void; refuse: (error?: string, cause?: Error) => void;
    settle: (status?: Outcome["status"], error?: string) => void;
  }> = [];
  const contexts = new Map<string, string>();
  const host = { capture: async () => {}, cancelOnAbort: true };
  const api = {
    runContext: {
      getRunContext({ runId }: { runId: string }) { return contexts.get(runId); },
      setRunContext({ runId, value }: { runId: string; value: string }) { contexts.set(runId, value); return true; },
    },
    config: {}, logger: { warn(text: string) { warnings.push(text); } },
    runtime: {
      agent: { session: {
        resolveStorePath() { return "local"; },
        async prepareSessionEntryPatch({ sessionKey, fallbackEntry, prepare }: {
          sessionKey: string; fallbackEntry: { sessionId: string };
          prepare: (row: object, context: object) => { sessionId: string } | null;
        }) {
          const id = sessions.get(sessionKey);
          const patch = prepare(fallbackEntry, { existingEntry: id && { sessionId: id } });
          if (patch) sessions.set(sessionKey, patch.sessionId);
        },
      } },
      system: {
        async captureSessionGeneration({ sessionKey }: { sessionKey: string }) {
          const sessionId = sessions.get(sessionKey);
          return sessionId ? { sessionId } : undefined;
        },
        async postSessionNotice(params: Notice) {
          notices.push(params);
          return { status: "posted", delivered: false };
        },
        async captureSessionEventTarget() { await host.capture(); return target; },
        enqueueSessionEvent(text: string, options: Options) {
          const key = `${sessions.get(options.sessionKey)}:${options.idempotencyKey}`;
          const acceptance = deferred<{ ok: boolean; error?: string; cause?: Error }>();
          const settlement = deferred<Outcome>();
          let started = false;
          let owns = false;
          const call = {
            text, options,
            accept() { acceptance.resolve({ ok: true }); recorded.add(key); started = true; },
            refuse(error = "Not admitted", cause?: Error) {
              if (owns) pending.delete(key);
              acceptance.resolve({ ok: false, error, cause });
              settlement.resolve({ status: "failed", executionStarted: false, error });
            },
            settle(status: Outcome["status"] = "completed", error?: string) {
              pending.delete(key);
              if (!started) acceptance.resolve({ ok: false, error: "Not admitted" });
              settlement.resolve({ status, executionStarted: started, error });
            },
          };
          calls.push(call);
          if (pending.has(key)) call.refuse();
          else if (recorded.has(key)) {
            acceptance.resolve({ ok: true });
            settlement.resolve({ status: "completed", previouslyCommitted: true, executionStarted: false });
          } else {
            owns = true;
            pending.add(key);
            options.abortSignal?.addEventListener("abort", () => {
              if (host.cancelOnAbort) call.settle("cancelled");
            }, { once: true });
          }
          return { accepted: acceptance.promise, settled: settlement.promise };
        },
      },
    },
  } as unknown as OpenClawPluginApi;
  async function start(decisions = f.decisions) {
    const jobs = scheduled(f.now);
    const engine = createDelivery(api, { decisions });
    await engine.service.start(jobs.ctx);
    const fire = async (advance = 0) => {
      f.clock.time += advance;
      do {
        jobs.fire();
        await flush();
      } while ([...jobs.timers.values()].some((at) => at <= f.now()));
    };
    return { ...jobs, engine, fire, stop: () => engine.service.stop!(jobs.ctx) };
  }
  async function answer(key: string, kind: "blocking" | "non-blocking" | "new" = "blocking") {
    const row = await f.add(key, caller, { blocking: kind === "blocking", title: `Question ${key}?`,
      options: [{ id: "yes", label: "Proceed", startsSession: kind === "new" }, { id: "no", label: "Stop" }] });
    const change = await f.decisions.answer(row.id, 1, { kind: "option", optionId: "yes" });
    f.clock.time++;
    return f.decisions.commit(row.id, change.pending!.opId);
  }
  const restart = () => start(createDecisionsWithStore(f.store, { now: f.now }));
  const get = async (id: string) => (await f.decisions.get(id))!;
  return { ...f, get, start, restart, answer, sessions, calls, notices, warnings, host, target, api, contexts };
}
