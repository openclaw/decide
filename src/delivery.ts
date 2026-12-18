import type { OpenClawPluginApi, OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";
import { commitOrder, committed, needsEvent, startsSession, transitionBatch } from "./delivery-batch.js";
import { formatAnswers, formatNewSession } from "./format.js";
import type { Decision, DecisionSource } from "./types.js";

export type DeliveryEngine = {
  service: OpenClawPluginService;
  kick(sessionKey: string): void;
  cancelSession(sessionKey: string, sessionId: string): void;
};

const RETRY_MS = 30_000;
const RETIRED = "The source session was reset or deleted.";

class SessionCollision extends Error {}

type DispatchRun = { controller: AbortController; sessionId?: string };

function unfinished(d: Decision): boolean {
  const { state, awaitingSettlement } = d.delivery;
  return committed(d) && (state === "queued" || state === "uncertain" || state === "failed" || (state === "sent" && !!awaitingSettlement));
}

function nextBatch(rows: Decision[]): Decision[] {
  const ready = rows.filter(unfinished).sort(commitOrder);
  const frozen = ready.find((d) => d.delivery.batchId && d.delivery.channel !== "prompt");
  if (frozen) return ready.filter((d) => d.delivery.batchId === frozen.delivery.batchId);
  const first = ready.find((d) => needsEvent(d) || startsSession(d));
  if (!first) return [];
  if (startsSession(first)) return [first];
  return ready.filter((d) => d.source.sessionId === first.source.sessionId && !startsSession(d));
}

async function reserveSession(api: OpenClawPluginApi, d: Decision, sessionKey: string, sessionId: string) {
  const { agentId } = d.source;
  const session = api.runtime.agent.session;
  // A keyed event requires an existing physical session. Reserve an ordinary row, never a harness.
  const entry = { sessionId, updatedAt: Date.now(), displayName: d.title };
  await session.prepareSessionEntryPatch({
    agentId, sessionKey, storePath: session.resolveStorePath(api.config.session?.store, { agentId }),
    fallbackEntry: entry, requireWriteSuccess: true,
    prepare: (_entry, { existingEntry }) => {
      if (!existingEntry && !d.delivery.awaitingSettlement) return entry;
      if (existingEntry?.sessionId !== sessionId) throw new SessionCollision("The new session was replaced or is already in use.");
      return null;
    },
  });
}

export function createDelivery(api: OpenClawPluginApi, { decisions }: { decisions: DecisionsApi }): DeliveryEngine {
  const system = api.runtime.system;
  const running = new Map<string, DispatchRun>();
  const recovering = new Map<string, Decision[]>();
  const requested = new Set<string>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  let unsubscribe: (() => void) | undefined;

  async function matchesSource({ agentId, sessionKey, sessionId }: DecisionSource) {
    const generation = await system.captureSessionGeneration({ agentId, sessionKey });
    if (generation?.sessionId === sessionId) return true;
    await decisions.retireSession(sessionKey, sessionId, RETIRED);
    return false;
  }

  async function dispatch(batch: Decision[], signal: AbortSignal) {
    const first = batch[0];
    const { agentId, sessionKey: sourceKey } = first.source;
    const fresh = startsSession(first);
    const channel = fresh ? "new-session" : "event";
    const batchId = (first.delivery.channel === channel && first.delivery.batchId) || crypto.randomUUID();
    const suffix = first.answer!.revision === 1 ? "" : `-r${first.answer!.revision}`;
    const sessionKey = fresh ? `agent:${agentId}:decide-${first.id.toLowerCase()}${suffix}` : sourceKey;
    const frozen: Decision[] = [];
    for (const row of batch) {
      signal.throwIfAborted();
      if (row.delivery.batchId === batchId && row.delivery.state !== "failed") {
        frozen.push(row);
      } else {
        frozen.push(await decisions.setDelivery(row.id, row.revision, {
          state: "queued", channel, batchId, answerRevision: row.answer!.revision,
          correction: row.delivery.correction, replacesRevision: row.delivery.replacesRevision,
          ...(fresh ? { newSessionKey: sessionKey } : {}),
        }));
      }
    }
    try {
      signal.throwIfAborted();
      if (fresh) {
        if (!(await matchesSource(first.source))) throw new SessionCollision(RETIRED);
        await reserveSession(api, first, sessionKey, batchId);
      }
      const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
      for (const row of frozen) {
        const current = await decisions.get(row.id);
        if (!current || !unfinished(current) || current.delivery.batchId !== batchId) return;
      }
      const text = fresh ? formatNewSession(first) : formatAnswers(frozen);
      if (fresh) {
        const generation = await system.captureSessionGeneration({ agentId, sessionKey });
        if (generation?.sessionId !== batchId) throw new SessionCollision("The new session changed before delivery.");
      } else if (!(await matchesSource(first.source))) {
        throw new SessionCollision(RETIRED);
      }
      signal.throwIfAborted();
      const receipt = system.enqueueSessionEvent(text, {
        agentId, sessionKey, expectedTarget, idempotencyKey: `decide:${batchId}`, abortSignal: signal,
        ...(fresh ? { createIfMissing: true } : { presentation: "internal" }),
      });
      const accepted = await receipt.accepted;
      if (!accepted.ok) throw new Error(accepted.error);
      signal.throwIfAborted();
      await transitionBatch(decisions, frozen, (delivery) => ({
        ...delivery, state: "sent", awaitingSettlement: true, at: Date.now(),
      }));
      const outcome = await receipt.settled;
      if (outcome.status !== "completed") throw new Error(outcome.error ?? `Delivery ${outcome.status}`);
      signal.throwIfAborted();
      await transitionBatch(decisions, frozen, ({ awaitingSettlement, ...delivery }) => delivery);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SessionCollision) {
        await transitionBatch(decisions, frozen, (delivery) => ({
          ...delivery, state: "undeliverable", awaitingSettlement: false, error: error.message,
        }));
        return;
      }
      await transitionBatch(decisions, frozen, ({ awaitingSettlement, ...delivery }) => ({
        ...delivery, state: "failed", error: error instanceof Error ? error.message : "Delivery failed", at: Date.now(),
      }));
      throw error;
    }
  }

  async function drain(sessionKey: string, run: DispatchRun) {
    const { signal } = run.controller;
    const recovery = recovering.get(sessionKey);
    if (recovery) {
      const checked = new Set<string>();
      for (const row of recovery) {
        signal.throwIfAborted();
        if (!checked.has(row.source.sessionId)) {
          await matchesSource(row.source);
          checked.add(row.source.sessionId);
        }
        if (row.delivery.state === "in-prompt") {
          await transitionBatch(decisions, [row], (delivery) => ({ ...delivery, state: "uncertain" }));
        }
      }
      signal.throwIfAborted();
      recovering.delete(sessionKey);
    }
    while (!signal.aborted) {
      requested.delete(sessionKey);
      const batch = nextBatch(await decisions.list({ sessionKey }));
      if (!batch.length) return;
      run.sessionId = batch[0].source.sessionId;
      await dispatch(batch, signal);
    }
  }

  function kick(sessionKey: string) {
    if (!unsubscribe || retries.has(sessionKey)) return;
    if (running.has(sessionKey)) {
      requested.add(sessionKey);
      return;
    }
    const controller = new AbortController();
    const run = { controller };
    running.set(sessionKey, run);
    void drain(sessionKey, run).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      api.logger.warn(`Decide delivery will retry: ${String(error)}`);
      retries.set(sessionKey, setTimeout(() => {
        retries.delete(sessionKey);
        kick(sessionKey);
      }, RETRY_MS));
    }).finally(() => {
      if (running.get(sessionKey) !== run) return;
      running.delete(sessionKey);
      if (requested.delete(sessionKey)) kick(sessionKey);
    });
  }

  async function start() {
    if (unsubscribe) return;
    unsubscribe = decisions.onChange(({ decision, previous }) => {
      if (unfinished(decision) && decision.delivery.state === "queued" &&
          (previous?.delivery.state !== "queued" || previous.status === "pending" || previous.answer?.revision !== decision.answer?.revision)) {
        kick(decision.source.sessionKey);
      }
    });
    for (const row of await decisions.list()) {
      if (!unsubscribe) return;
      if (row.status !== "open" && row.status !== "pending" && !unfinished(row) && row.delivery.state !== "in-prompt") continue;
      const key = row.source.sessionKey;
      const rows = recovering.get(key) ?? [];
      rows.push(row);
      recovering.set(key, rows);
    }
    for (const key of recovering.keys()) kick(key);
  }

  function cancelSession(sessionKey: string, sessionId: string) {
    const run = running.get(sessionKey);
    if (run?.sessionId === sessionId) run.controller.abort();
  }

  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
    for (const run of running.values()) run.controller.abort();
    recovering.clear();
    running.clear();
    requested.clear();
  }

  return { service: { id: "decide-delivery", start, stop }, kick, cancelSession };
}
