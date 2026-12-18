import type { Inbox, Tab } from "./inbox.js";

/** The host strips the p. prefix before passing page props to Decide. */
export type PageProps = Readonly<Record<string, string>>;
export type PageLocation = {
  view: Tab;
  decision?: string;
  conversation?: boolean;
};

/** Missing visibility defers to the local preference and then the viewport. */
export function readLocation(props: PageProps): PageLocation {
  return {
    view: props.view === "done" ? "done" : "open",
    decision: /^D-\d+$/.test(props.decision) ? props.decision : undefined,
    conversation:
      props.conversation === "1" ? true : props.conversation === "0" ? false : undefined,
  };
}

/** Navigation and session-panel links use the same host page target. */
export function pageTarget({ view, decision, conversation }: PageLocation) {
  const params: Record<string, string> = { view };
  if (decision) params.decision = decision;
  if (conversation !== undefined) params.conversation = conversation ? "1" : "0";
  return { id: "decide", params };
}

/** Ignore repeated host updates and echoes of the page's own navigation. */
export function sameLocation(a: PageLocation, b: PageLocation) {
  return a.view === b.view && a.decision === b.decision && a.conversation === b.conversation;
}

/** Follow a linked decision across tabs. Unknown or pending ids leave the requested tab intact. */
export function resolveLocation(data: Inbox, location: PageLocation) {
  const { decision, view } = location;
  if (decision) {
    for (const tab of ["open", "done"] as const) {
      const row = data[tab].find((d) => d.id === decision);
      if (row) return { tab, row };
    }
  }
  return { tab: view, row: undefined };
}
