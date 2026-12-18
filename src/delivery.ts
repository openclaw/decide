import type { OpenClawPluginApi, OpenClawPluginServiceV2 } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import { commitOrder, committed, needsEvent, startsSession, transitionBatch } from "./delivery-batch.js";
import type { DispatchRecord } from "./dispatch-record.js";
import { formatAnswers, formatNewSession } from "./format.js";
import { needsRetirement } from "./lifecycle.js";
import { expired, settleClaims } from "./prompt-claims.js";
import type { Decision, DecisionSource, Delivery } from "./types.js";

export type DeliveryEngine = {
  service: OpenClawPluginServiceV2;
  kick(sessionKey: string): void;
  cancelSession(sessionKey: string, sessionId: string): void;
};

type Scheduler = Parameters<OpenClawPluginServiceV2["start"]>[0]["scheduler"];
const RETRY_MS = 30_000;
const RETIRED = "The source session was reset or deleted.";
// The host accepts at most 100 comparison conditions per state write.
const MAX_BATCH = 100;

class SessionCollision extends Error {}
type DispatchRun = { controller: AbortController; sessionId?: string; requested?: boolean };

function unfinished(d: Decision): boolean {
  if (d.delivery.state === "undeliverable") return false;
  const { state, awaitingSettlement, channel } = d.delivery;
  const retry = state === "failed" || !!awaitingSettlement || !!d.delivery.preparing;
  if (d.status === "pending") return !!d.answer && retry;
  return committed(d) && (state === "queued" || retry || (state === "uncertain" && channel === "prompt"));
}

function nextBatch(rows: Decision[]): Decision[] {
  const ready = rows.filter(unfinished).sort(commitOrder);
  const frozen = ready.find((d) => d.delivery.batchId && d.delivery.channel !== "prompt");
  if (frozen) return ready.filter((d) => d.delivery.batchId === frozen.delivery.batchId);
  const first = ready.find((d) => committed(d) && (needsEvent(d) || startsSession(d)));
  if (!first) return [];
  if (startsSession(first)) return [first];
  return ready.filter((d) => committed(d) && d.source.sessionId === first.source.sessionId &&
    d.source.agentId === first.source.agentId && !startsSession(d)).slice(0, MAX_BATCH);
}

function requeue(d: Delivery): Delivery {
  return { state: "queued", answerRevision: d.answerRevision, correction: d.correction,
    replacesRevision: d.replacesRevision, reservedSessionId: d.reservedSessionId };
}

async function reserveSession(api: OpenClawPluginApi, d: Decision, record: DispatchRecord) {
  const { agentId, sessionKey, sessionId } = record;
  const session = api.runtime.agent.session;
  // A keyed event requires an existing physical session. Reserve an ordinary row, never a harness.
  const entry = { sessionId, updatedAt: Date.now(), displayName: d.title };
  await session.prepareSessionEntryPatch({
    agentId, sessionKey, storePath: session.resolveStorePath(api.config.session?.store, { agentId }),
    fallbackEntry: entry, requireWriteSuccess: true,
    prepare: (_entry, { existingEntry }) => {
      if (!existingEntry) return entry;
      if (existingEntry.sessionId !== sessionId) throw new SessionCollision("The new session was replaced or is already in use.");
      return null;
    },
  });
}

function freeze(batch: Decision[]): DispatchRecord {
  const first = batch[0];
  const fresh = startsSession(first);
  const batchId = crypto.randomUUID();
  const suffix = first.answer!.revision === 1 ? "" : `-r${first.answer!.revision}`;
  const { agentId, sessionKey, sessionId } = first.source;
  return {
    batchId, idempotencyKey: `decide:${batchId}`, agentId,
    members: batch.map((d) => ({ id: d.id, answerRevision: d.answer!.revision })),
    channel: fresh ? "new-session" : "event",
    sessionKey: fresh ? `agent:${agentId}:decide-${first.id.toLowerCase()}${suffix}` : sessionKey,
    sessionId: fresh ? first.delivery.reservedSessionId ?? batchId : sessionId,
    text: fresh ? formatNewSession(first) : formatAnswers(batch),
  };
}

export function createDelivery(api: OpenClawPluginApi, { decisions }: { decisions: DecisionsApi }): DeliveryEngine {
  const system = api.runtime.system;
  const running = new Map<string, DispatchRun>();
  const recovering = new Set<string>();
  const retries = new Set<string>();
  const expiry = new Map<string, () => void>();
  let scheduler: Scheduler | undefined;
  let unsubscribe: (() => void) | undefined;

  async function matchesSource({ agentId, sessionKey, sessionId }: DecisionSource) {
    const generation = await system.captureSessionGeneration({ agentId, sessionKey });
    if (generation?.sessionId === sessionId) return true;
    await decisions.retireSession(sessionKey, sessionId, RETIRED);
    return false;
  }

  async function prepare(batch: Decision[], record: DispatchRecord, signal: AbortSignal) {
    const claimed: Decision[] = [];
    try {
      for (const row of batch) {
        signal.throwIfAborted();
        claimed.push(await decisions.setDelivery(row.id, row.revision, {
          ...requeue(row.delivery), preparing: true, batchId: record.batchId, channel: record.channel,
          ...(record.channel === "new-session" ? { newSessionKey: record.sessionKey, reservedSessionId: record.sessionId } : {}),
        }));
      }
    } catch (error) {
      if (!(error instanceof DecisionConflictError)) throw error;
      await transitionBatch(decisions, claimed, requeue);
      return [];
    }
    return claimed;
  }

  async function dispatch(batch: Decision[], signal: AbortSignal) {
    const first = batch[0];
    const linked = first.delivery.batchId && first.delivery.channel !== "prompt";
    const saved = linked ? await decisions.dispatches.read(first) : undefined;
    if (linked && !saved) {
      // Only a preparation with no admission record can safely acquire a new key.
      await transitionBatch(decisions, batch, (d) => d.preparing ? requeue(d) : {
        ...d, state: "uncertain", awaitingSettlement: false, error: "No saved dispatch payload.",
      });
      return;
    }
    const record = saved ?? freeze(batch);
    const frozen = saved ? batch : await prepare(batch, record, signal);
    if (!frozen.length) return;
    const { agentId, sessionKey, sessionId, channel, text, idempotencyKey } = record;
    const fresh = channel === "new-session";
    let admitted = !!saved;
    try {
      signal.throwIfAborted();
      if (!(await matchesSource(first.source))) return;
      if (fresh && !saved) await reserveSession(api, first, record);
      const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
      if (fresh) {
        const generation = await system.captureSessionGeneration({ agentId, sessionKey });
        if (generation?.sessionId !== sessionId) throw new SessionCollision("The new session changed before delivery.");
      }
      if (!(await matchesSource(first.source))) return;
      signal.throwIfAborted();
      if (!saved && !(await decisions.dispatches.admit(frozen, record))) {
        await transitionBatch(decisions, frozen, requeue);
        return;
      }
      admitted = true;
      signal.throwIfAborted();
      const receipt = system.enqueueSessionEvent(text, {
        agentId, sessionKey, expectedTarget, idempotencyKey, abortSignal: signal,
        ...(fresh ? { createIfMissing: true } : { presentation: "internal" }),
      });
      let outcome;
      try {
        const accepted = await receipt.accepted;
        if (!accepted.ok) throw new Error(accepted.error);
        signal.throwIfAborted();
        await transitionBatch(decisions, frozen, ({ preparing, error, ...d }) => ({
          ...d, state: "uncertain", admitted: true, awaitingSettlement: true, at: Date.now(),
        }));
      } finally {
        // Even a failed bookkeeping write must not detach an admitted turn from its scheduler job.
        outcome = await receipt.settled;
      }
      signal.throwIfAborted();
      if (outcome.status !== "completed") throw new Error(outcome.error ?? `Delivery ${outcome.status}`);
      await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, error, ...d }) => ({
        ...d, admitted: true, at: Date.now(),
        ...(outcome.executionStarted ? { state: "sent" } : {
          state: "uncertain", error: "Input recorded; execution could not be confirmed.",
        }),
      }));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SessionCollision) {
        await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, ...d }) => ({
          ...d, state: "undeliverable", error: error.message,
        }));
        return;
      }
      // A failed journal write can have an unknown outcome. Recovery reads it before choosing a key.
      if (admitted) {
        await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, ...d }) => ({
          ...d, state: "failed", admitted: true, error: error instanceof Error ? error.message : "Delivery failed", at: Date.now(),
        }));
      }
      throw error;
    }
  }

  async function drain(sessionKey: string, run: DispatchRun, signal: AbortSignal) {
    if (recovering.has(sessionKey)) {
      const checked = new Map<string, boolean>();
      for (const row of await decisions.list({ sessionKey })) {
        signal.throwIfAborted();
        if (!needsRetirement(row)) continue;
        const id = row.source.sessionId;
        if (!checked.has(id)) checked.set(id, await matchesSource(row.source));
        if (!checked.get(id)) continue;
        const claim = row.promptClaim;
        if (claim && scheduler) {
          if (expired(api, claim, scheduler.now())) await settleClaims(decisions, [row], false);
          else trackClaim(row);
        } else if (row.delivery.state === "in-prompt" && !claim) {
          await transitionBatch(decisions, [row], (d) => ({ ...d, state: "uncertain" }));
        }
      }
      recovering.delete(sessionKey);
    }
    while (!signal.aborted) {
      run.requested = false;
      const batch = nextBatch(await decisions.list({ sessionKey }));
      if (!batch.length) return;
      run.sessionId = batch[0].source.sessionId;
      await dispatch(batch, signal);
    }
  }

  function trackClaim(row: Decision) {
    const owner = scheduler;
    const claim = row.promptClaim;
    if (!owner || owner.signal.aborted || !claim || claim.expiresAt <= owner.now() || expiry.has(claim.batchId)) return;
    const key = row.source.sessionKey;
    const { batchId } = claim;
    const { cancel } = owner.schedule({ id: `claim:${batchId}`, atMs: claim.expiresAt, run() {
      expiry.delete(batchId);
      recovering.add(key);
      kick(key);
    } });
    expiry.set(batchId, cancel);
  }

  function schedule(sessionKey: string, delayMs: number) {
    const owner = scheduler;
    if (!owner || owner.signal.aborted) return;
    owner.schedule({
      id: `dispatch:${sessionKey}`, delayMs,
      async run() {
        if (owner.signal.aborted || scheduler !== owner) return;
        retries.delete(sessionKey);
        const run: DispatchRun = { controller: new AbortController() };
        running.set(sessionKey, run);
        const signal = AbortSignal.any([owner.signal, run.controller.signal]);
        try {
          await drain(sessionKey, run, signal);
        } catch (error) {
          if (signal.aborted) return;
          api.logger.warn(`Decide delivery will retry: ${String(error)}`);
          retries.add(sessionKey);
          schedule(sessionKey, RETRY_MS);
        } finally {
          running.delete(sessionKey);
          if (run.requested) kick(sessionKey);
        }
      },
    });
  }

  function kick(sessionKey: string) {
    if (retries.has(sessionKey)) return;
    const run = running.get(sessionKey);
    if (run) run.requested = true;
    else schedule(sessionKey, 0);
  }

  const service: OpenClawPluginServiceV2 = {
    apiVersion: 2, id: "decide-delivery",
    async start(ctx) {
      if (unsubscribe) return;
      scheduler = ctx.scheduler;
      unsubscribe = decisions.onChange(({ decision, previous }) => {
        if (decision.promptClaim && !previous?.promptClaim) trackClaim(decision);
        if (previous?.promptClaim?.context && !decision.promptClaim) {
          expiry.get(previous.promptClaim.batchId)?.();
          expiry.delete(previous.promptClaim.batchId);
        }
        if (unfinished(decision) && decision.delivery.state === "queued" &&
            (previous?.delivery.state !== "queued" || previous.status === "pending" || previous.answer?.revision !== decision.answer?.revision)) {
          kick(decision.source.sessionKey);
        }
      });
      for (const row of await decisions.list()) {
        if (scheduler !== ctx.scheduler) return;
        if (needsRetirement(row)) {
          recovering.add(row.source.sessionKey);
        }
      }
      for (const key of recovering) kick(key);
    },
    async stop(ctx) {
      unsubscribe?.();
      unsubscribe = undefined;
      scheduler = undefined;
      await ctx.scheduler.stop();
      recovering.clear();
      retries.clear();
      expiry.clear();
    },
  };

  function cancelSession(sessionKey: string, sessionId: string) {
    const run = running.get(sessionKey);
    if (run?.sessionId === sessionId) run.controller.abort();
  }

  return { service, kick, cancelSession };
}
