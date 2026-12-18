import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type Source = { agentId: string; sessionKey: string; sessionId?: string };
type Entry = { sessionId: string; displayName?: string; label?: string };

export function fallbackTitle({ sessionKey, sessionId }: Source) {
  const short = (sessionId || sessionKey.split(":").at(-1) || sessionKey).slice(0, 8);
  return `Session · ${short}`;
}

/** One exact-key metadata read per agent, scoped to the rows in this response. */
export async function readSessionTitles(api: OpenClawPluginApi, sources: Source[]) {
  const keys = new Map<string, Set<string>>();
  for (const { agentId, sessionKey } of sources) {
    if (!keys.has(agentId)) keys.set(agentId, new Set());
    keys.get(agentId)!.add(sessionKey);
  }
  const entries = new Map<string, Map<string, Entry>>();
  await Promise.all(
    Array.from(keys, async ([agentId, sessionKeys]) => {
      try {
        const session = api.runtime.agent.session;
        const rows = await session.listSessionEntriesByKeyAsync({
          agentId,
          storePath: session.resolveStorePath(api.config.session?.store, { agentId }),
          keySelection: { kind: "exact", keys: [...sessionKeys] },
        });
        entries.set(agentId, new Map(rows.map(({ sessionKey, entry }) => [sessionKey, entry])));
      } catch {
        // Session metadata is optional; a missing store must not hide the inbox.
      }
    }),
  );
  return (source: Source) => {
    const entry = entries.get(source.agentId)?.get(source.sessionKey);
    if (!entry || (source.sessionId && source.sessionId !== entry.sessionId)) {
      return fallbackTitle(source);
    }
    return entry.displayName?.trim() || entry.label?.trim() || fallbackTitle(source);
  };
}
