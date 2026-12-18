import type { OpenClawPluginApi, OpenClawPluginServiceV2 } from "openclaw/plugin-sdk/plugin-entry";
import { DecisionConflictError, type DecisionsApi } from "./decisions-api.js";
import {
  commitOrder, committed, dispatchDelivery, startsSession, transitionBatch, withDispatchDelivery,
} from "./delivery-batch.js";
import type { DispatchRecord } from "./dispatch-record.js";
import { formatAnswers, formatNewSession, mayRepeat } from "./format.js";
import { needsRetirement } from "./lifecycle.js";
import { liveClaim, settleClaims } from "./prompt-claims.js";
import { postReceipt } from "./receipt.js";
import type { Decision, DecisionSource, Delivery } from "./types.js";

export type DeliveryEngine = {
  service: OpenClawPluginServiceV2;
  kick(sessionKey: string): void;
  cancelSession(sessionKey: string, sessionId: string): void;
};

type Scheduler = Parameters<OpenClawPluginServiceV2["start"]>[0]["scheduler"];
const MAX_BATCH_WAIT_MS = 10_000;
const RETRY_MS = 30_000;
const RETIRED = "The source session was reset or deleted.";
// The host accepts at most 100 comparison conditions per state write.
const MAX_BATCH = 100;

class SessionCollision extends Error {}

// The host supplies a typed cause on refusal but only a string on settlement.
function archived(error: unknown): boolean {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (cause instanceof Error && cause.name === "SessionWorkStartError" &&
      "reason" in cause && cause.reason === "archived") return true;
  return /^(?:SessionWorkStartError: )?Session ".+" is archived\./.test(
    error instanceof Error ? error.message : String(error),
  );
}

async function undeliverable(decisions: DecisionsApi, frozen: Decision[], error: string) {
  await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, ...d }) => ({
    ...d, state: "undeliverable", error,
  }));
}

const ARCHIVED = "The session is archived. Restore it before starting new work.";

type DispatchRun = {
  controller: AbortController;
  sessionId?: string;
  requested?: boolean;
  work: Promise<void>[];
};
type InFlight = { source: DecisionSource; controller: AbortController; admitting: boolean };

// Prepared rows reserve slots before admission. The journal owns them afterwards,
// even if corrections replace every member's current delivery state.
function freeSlot(rows: Decision[], journal: DispatchRecord[]) {
  const used = new Set(journal.filter((r) => r.pendingSource).map((r) => r.journalSlot));
  for (const row of rows) {
    if (unfinished(row) && frozenId(row)) used.add(dispatchDelivery(row).journalSlot ?? 0);
  }
  let index = 0;
  while (used.has(index)) index++;
  return index;
}

function unfinished(d: Decision): boolean {
  if (!d.answer || d.answer.by !== "person" || d.promptClaim?.answerRevision === d.answer.revision) return false;
  const { state, awaitingSettlement, channel, preparing } = dispatchDelivery(d);
  if (state === "undeliverable") return false;
  const retry = state === "failed" || !!awaitingSettlement || !!preparing;
  if (d.status === "pending") return retry;
  return committed(d) && (state === "queued" || retry || (state === "uncertain" && channel === "prompt"));
}

function frozenId(row: Decision) {
  const { channel, batchId } = dispatchDelivery(row);
  return channel === "event" || channel === "new-session" ? batchId : undefined;
}

function sameSource(a: Decision, b: Decision) {
  return a.source.sessionId === b.source.sessionId && a.source.agentId === b.source.agentId;
}

type Batch = { rows: Decision[]; saved?: DispatchRecord };

function nextBatch(
  rows: Decision[], journal: DispatchRecord[], busy: Set<string>, sourceBlocked: boolean, retries: Set<string>,
): Batch | undefined {
  const ready = rows.filter((d) => unfinished(d) && !busy.has(frozenId(d) ?? "")).sort(commitOrder);
  const linked = new Set(ready.map(frozenId));
  const outstanding = journal.filter((r) => !busy.has(r.batchId) && (r.pendingSource || linked.has(r.batchId)));
  // A replay can have zero linked rows. Only the frozen record determines the
  // message; the remaining rows are targets for delivery-state updates only.
  const replay = (saved: DispatchRecord) => ({ saved, rows: ready.filter((d) => frozenId(d) === saved.batchId) });
  const launch = outstanding.find((r) => r.channel === "new-session" && !retries.has(r.batchId));
  if (launch) return replay(launch);
  const fresh = ready.find((d) => startsSession(d) && !retries.has(frozenId(d) ?? ""));
  if (fresh) return { rows: [fresh] };
  if (sourceBlocked) return;
  const saved = outstanding.find((r) => r.channel === "event");
  if (saved) return retries.has(saved.batchId) ? undefined : replay(saved);
  const source = ready.filter((d) => !startsSession(d));
  const missing = source.map(frozenId).find(Boolean);
  if (missing) return { rows: source.filter((d) => frozenId(d) === missing) };
  const first = source.find(committed);
  if (!first) return;
  return { rows: source.filter((d) => committed(d) && sameSource(d, first)).slice(0, MAX_BATCH) };
}

function requeue(d: Delivery): Delivery {
  return { state: "queued", answerRevision: d.answerRevision, correction: d.correction,
    replacesRevision: d.replacesRevision, reservedSessionId: d.reservedSessionId, ...(mayRepeat(d) ? { mayRepeat: true } : {}) };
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

function freeze(batch: Decision[], admissionSequence: number, journalSlot: number): DispatchRecord {
  const first = batch[0];
  const fresh = startsSession(first);
  const batchId = crypto.randomUUID();
  const suffix = first.answer!.revision === 1 ? "" : `-r${first.answer!.revision}`;
  const { agentId, sessionKey, sessionId } = first.source;
  return {
    batchId, admissionSequence, journalSlot, pendingSource: first.source, idempotencyKey: `decide:${batchId}`, agentId,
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
  const inFlight = new Map<string, InFlight>();
  const expiry = new Map<string, () => void>();
  let scheduler: Scheduler | undefined;
  let unsubscribe: (() => void) | undefined;

  async function captureSource({ agentId, sessionKey, sessionId }: DecisionSource) {
    const generation = await system.captureSessionGeneration({ agentId, sessionKey });
    if (generation?.sessionId === sessionId) return generation;
    await decisions.retireSession(sessionKey, sessionId, RETIRED);
  }

  async function prepare(batch: Decision[], record: DispatchRecord, signal: AbortSignal) {
    const claimed: Decision[] = [];
    try {
      for (const row of batch) {
        signal.throwIfAborted();
        claimed.push(await decisions.setDelivery(row.id, row.revision, withDispatchDelivery(row, {
          ...requeue(dispatchDelivery(row)), journalSlot: record.journalSlot, preparing: true, batchId: record.batchId, channel: record.channel,
          ...(record.channel === "new-session" ? { newSessionKey: record.sessionKey, reservedSessionId: record.sessionId } : {}),
        })));
      }
    } catch (error) {
      if (!(error instanceof DecisionConflictError)) throw error;
      await transitionBatch(decisions, claimed, requeue);
      return [];
    }
    return claimed;
  }

  async function dispatch(
    { rows: batch, saved }: Batch, journal: DispatchRecord[], journalSlot: number, run: DispatchRun, signal: AbortSignal,
  ) {
    const first = batch[0];
    if (!saved && frozenId(first)) {
      // Only a preparation with no admission record can safely acquire a new key.
      await transitionBatch(decisions, batch, (d) => d.preparing ? requeue(d) : {
        ...d, state: "uncertain", awaitingSettlement: false, error: "No saved dispatch payload.",
      });
      return;
    }
    // The single source drain assigns the sequence at admission. Reusing a slot
    // always writes a higher sequence, preserving the high-water mark on restart.
    const record = saved ?? freeze(batch, (journal.at(-1)?.admissionSequence ?? 0) + 1, journalSlot);
    const source = record.pendingSource ?? first.source;
    const frozen = saved ? batch : await prepare(batch, record, signal);
    if (!saved && !frozen.length) return;
    const { agentId, sessionKey, sessionId, channel, text, idempotencyKey } = record;
    const fresh = channel === "new-session";
    let admitted = !!saved;
    try {
      signal.throwIfAborted();
      if (!(await captureSource(source))) return decisions.dispatches.finish(record);
      if (fresh && !saved) await reserveSession(api, first, record);
      const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
      if (fresh) {
        const generation = await system.captureSessionGeneration({ agentId, sessionKey });
        if (generation?.sessionId !== sessionId) throw new SessionCollision("The new session changed before delivery.");
      }
      const generation = await captureSource(source);
      if (!generation) return decisions.dispatches.finish(record);
      signal.throwIfAborted();
      // The journal guards members; also regroup if a different answer arrived during capture.
      if (!saved && ((!fresh && run.requested) || !(await decisions.dispatches.admit(frozen, record)))) {
        await transitionBatch(decisions, frozen, requeue);
        return;
      }
      admitted = true;
      signal.throwIfAborted();
      const flight: InFlight = { source, controller: new AbortController(), admitting: !fresh };
      const eventSignal = AbortSignal.any([signal, flight.controller.signal]);
      const receipt = system.enqueueSessionEvent(text, {
        agentId, sessionKey, expectedTarget, idempotencyKey, abortSignal: eventSignal,
        ...(fresh ? { createIfMissing: true } : { presentation: "internal" }),
      });
      inFlight.set(record.batchId, flight);
      run.work.push(settle({ flight, receipt, frozen, generation, record, eventSignal })
        .then(() => { if (!eventSignal.aborted) return decisions.dispatches.finish(record); })
        .catch((error) => { if (!eventSignal.aborted) retry(source.sessionKey, record.batchId, error); })
        .finally(() => { inFlight.delete(record.batchId); }));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SessionCollision || archived(error)) {
        await undeliverable(decisions, frozen, error instanceof SessionCollision ? error.message : ARCHIVED);
        if (admitted) await decisions.dispatches.finish(record);
        return;
      }
      // A failed journal write can have an unknown outcome. Recovery reads it before choosing a key.
      if (admitted) await failed(frozen, error);
      throw error;
    }
  }

  async function settle({ flight, receipt, frozen, generation, record, eventSignal }: {
    flight: InFlight;
    receipt: ReturnType<typeof system.enqueueSessionEvent>;
    frozen: Decision[];
    generation: NonNullable<Awaited<ReturnType<typeof captureSource>>>;
    record: DispatchRecord;
    eventSignal: AbortSignal;
  }) {
    try {
      let outcome;
      try {
        const accepted = await receipt.accepted;
        if (!accepted.ok) throw new Error(accepted.error, { cause: accepted.cause });
        eventSignal.throwIfAborted();
        await transitionBatch(decisions, frozen, ({ preparing, error, ...d }) => ({
          ...d, state: "uncertain", admitted: true, awaitingSettlement: true, at: Date.now(),
        }));
        // Host follow-ups preserve admission order. Only the next source admission waits.
        if (flight.admitting) {
          flight.admitting = false;
          kick(flight.source.sessionKey);
        }
      } finally {
        outcome = await receipt.settled;
      }
      eventSignal.throwIfAborted();
      if (outcome.status !== "completed") throw new Error(outcome.error ?? `Delivery ${outcome.status}`);
      await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, error, ...d }) => ({
        ...d, admitted: true, at: Date.now(),
        ...(outcome.executionStarted ? { state: "sent" } : {
          state: "uncertain", error: "Input recorded; execution could not be confirmed.",
        }),
      }));
      if (outcome.executionStarted) {
        if (record.channel === "new-session") kick(flight.source.sessionKey);
        else void postReceipt(api, generation, record);
      }
    } catch (error) {
      if (eventSignal.aborted) return;
      if (archived(error)) {
        await undeliverable(decisions, frozen, ARCHIVED);
        kick(flight.source.sessionKey);
        return;
      }
      await failed(frozen, error);
      throw error;
    }
  }

  async function failed(frozen: Decision[], error: unknown) {
    await transitionBatch(decisions, frozen, ({ preparing, awaitingSettlement, ...d }) => ({
      ...d, state: "failed", admitted: true, error: error instanceof Error ? error.message : "Delivery failed", at: Date.now(),
    }));
  }

  function retry(sessionKey: string, batchId: string, error: unknown) {
    const owner = scheduler;
    if (!owner || owner.signal.aborted) return;
    api.logger.warn(`Decide delivery will retry: ${String(error)}`);
    retries.add(batchId);
    owner.schedule({ id: `retry:${batchId}`, delayMs: RETRY_MS, run() {
      retries.delete(batchId);
      kick(sessionKey);
    } });
  }

  async function drain(sessionKey: string, run: DispatchRun, signal: AbortSignal) {
    if (recovering.has(sessionKey)) {
      const checked = new Map<string, boolean>();
      for (const row of await decisions.list({ sessionKey })) {
        signal.throwIfAborted();
        if (!needsRetirement(row)) continue;
        const id = row.source.sessionId;
        if (!checked.has(id)) checked.set(id, Boolean(await captureSource(row.source)));
        if (!checked.get(id)) continue;
        const claim = row.promptClaim;
        if (claim && scheduler) {
          if (liveClaim(api, claim)) trackClaim(row);
          else await settleClaims(decisions, [row], false);
        } else if (row.delivery.state === "in-prompt" && !claim) {
          await transitionBatch(decisions, [row], (d) => ({ ...d, state: "uncertain", channel: "prompt" }));
        }
      }
      recovering.delete(sessionKey);
    }
    while (!signal.aborted) {
      run.requested = false;
      // A settlement may complete while list() is reading an older snapshot.
      const busy = new Set(inFlight.keys());
      const blocked = [...inFlight.values()].some((f) => f.admitting && f.source.sessionKey === sessionKey);
      const [rows, journal] = await Promise.all([decisions.list({ sessionKey }), decisions.dispatches.list(sessionKey)]);
      const batch = nextBatch(rows, journal, busy, blocked, retries);
      if (!batch || !scheduler || signal.aborted) return;
      // A crash after storing a terminal result but before releasing the slot
      // needs only cleanup. A correction, by contrast, has a different batch ID.
      const saved = batch.saved;
      if (saved && !batch.rows.length && rows.some(({ delivery }) =>
        delivery.batchId === saved.batchId || delivery.sourceNotice?.batchId === saved.batchId)) {
        await decisions.dispatches.finish(saved);
        continue;
      }
      const first = batch.rows[0];
      if (!batch.saved && !frozenId(first) && !startsSession(first) && rows.some((d) => d.status === "pending" && sameSource(d, first))) {
        // Commit, undo or withdrawal wakes us sooner. Don't race the undo service at commitAt.
        const wait = (first.answer!.committedAt ?? first.answer!.at) + MAX_BATCH_WAIT_MS - scheduler.now();
        if (wait > 0) {
          schedule(sessionKey, wait);
          return;
        }
      }
      run.sessionId = (batch.saved?.pendingSource ?? first.source).sessionId;
      await dispatch(batch, journal, freeSlot(rows, journal), run, signal);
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
        const run: DispatchRun = { controller: new AbortController(), work: [] };
        running.set(sessionKey, run);
        const signal = AbortSignal.any([owner.signal, run.controller.signal]);
        try {
          await drain(sessionKey, run, signal);
        } catch (error) {
          if (signal.aborted) return;
          api.logger.warn(`Decide delivery will retry: ${String(error)}`);
          schedule(sessionKey, RETRY_MS);
        } finally {
          running.delete(sessionKey);
          if (run.requested) kick(sessionKey);
          // The scheduler owns and joins settlements, but they no longer own the drain.
          await Promise.allSettled(run.work);
        }
      },
    });
  }

  function kick(sessionKey: string) {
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
        if (previous?.promptClaim?.context && !decision.promptClaim) {
          expiry.get(previous.promptClaim.batchId)?.();
          expiry.delete(previous.promptClaim.batchId);
        }
        const key = decision.source.sessionKey;
        const run = running.get(key);
        if (run && decision.status === "pending" && previous?.status !== "pending") run.requested = true;
        if ((previous?.status === "pending" && decision.status !== "pending") ||
            (previous?.promptClaim && !decision.promptClaim && unfinished(decision))) kick(key);
      });
      for (const key of await decisions.dispatches.pendingSessions()) {
        if (scheduler !== ctx.scheduler) return;
        recovering.add(key);
      }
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
    for (const { source, controller } of inFlight.values()) {
      if (source.sessionKey === sessionKey && source.sessionId === sessionId) controller.abort();
    }
  }

  return { service, kick, cancelSession };
}
