export type TextSegment = { text: string; href?: string };

// A Markdown link `[label](https://…)` or a bare http(s) URL.
const LINK = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)\)|https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?'"*_~]$/;
const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, char: string) {
  return text.split(char).length - 1;
}

/** Drop sentence punctuation and unmatched closing brackets that follow a bare URL. */
function trimUrl(url: string) {
  for (;;) {
    const last = url.at(-1) ?? "";
    if (TRAILING.test(last)) url = url.slice(0, -1);
    else if (PAIRS[last] && count(url, PAIRS[last]) < count(url, last)) url = url.slice(0, -1);
    else return url;
  }
}

/** Only absolute http(s) URLs become links. */
export function safeHref(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Split text into plain and link runs. A Markdown link shows only its label. */
export function linkSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let plain = 0;
  for (const match of text.matchAll(LINK)) {
    const start = match.index ?? 0;
    const [whole, label, target] = match;
    const raw = label === undefined ? trimUrl(whole) : whole;
    const href = safeHref(label === undefined ? raw : target);
    if (!href) continue;
    if (start > plain) segments.push({ text: text.slice(plain, start) });
    segments.push({ text: label ?? raw, href });
    plain = start + raw.length;
  }
  if (plain < text.length) segments.push({ text: text.slice(plain) });
  return segments;
}
