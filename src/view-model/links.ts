export type TextSegment = { text: string; href?: string };

// A Markdown link `[label](https://…)` or a bare http(s) URL.
const LINK = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)\)|https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,;:!?'"*_~]$/;
const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Drop sentence punctuation and unmatched closing brackets that follow a bare URL. */
function trimUrl(url: string) {
  const counts: Record<string, number> = { "(": 0, ")": 0, "[": 0, "]": 0, "{": 0, "}": 0 };
  for (const char of url) if (char in counts) counts[char]++;
  let end = url.length;
  while (end > 0) {
    const last = url[end - 1];
    const open = PAIRS[last];
    if (TRAILING.test(last)) end--;
    else if (open && counts[open] < counts[last]) {
      counts[last]--;
      end--;
    } else break;
  }
  return url.slice(0, end);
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
