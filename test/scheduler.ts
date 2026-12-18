import type { OpenClawPluginServiceV2 } from "openclaw/plugin-sdk/plugin-entry";

type Context = Parameters<OpenClawPluginServiceV2["start"]>[0];
type Job = Parameters<Context["scheduler"]["schedule"]>[0];

export function scheduled(now = Date.now) {
  const controller = new AbortController();
  const timers = new Map<Job["run"], number>();
  const jobs = new Map<string, Job>();
  const running = new Set<Promise<unknown>>();
  const errors: string[] = [];
  const scheduler = {
    signal: controller.signal,
    now,
    schedule(job: Job) {
      if (controller.signal.aborted) throw new Error("scheduler closed");
      const old = jobs.get(job.id);
      if (old) timers.delete(old.run);
      jobs.set(job.id, job);
      timers.set(job.run, "atMs" in job ? job.atMs : now() + job.delayMs);
      const cancel = () => {
        if (jobs.get(job.id) === job) jobs.delete(job.id);
        timers.delete(job.run);
      };
      return { cancel, async stop() { cancel(); await Promise.all(running); } };
    },
    async stop() {
      controller.abort();
      timers.clear();
      jobs.clear();
      await Promise.all(running);
    },
  };
  const ctx = { scheduler, logger: { error: (message: string) => errors.push(message) } } as unknown as Context;
  function fire() {
    for (const [run, at] of [...timers]) {
      if (at > now() || !timers.delete(run)) continue;
      const work = Promise.resolve(run()).finally(() => running.delete(work));
      running.add(work);
    }
  }
  return { ctx, timers, running, errors, fire, async tick() { fire(); await Promise.all(running); } };
}
