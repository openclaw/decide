import assert from "node:assert/strict";
import test from "node:test";
import { linkSegments, safeHref } from "../src/view-model/links.js";

const links = (text: string) => linkSegments(text).filter((s) => s.href).map((s) => [s.text, s.href]);
const joined = (text: string) => linkSegments(text).map((s) => s.text).join("");

test("a bare URL followed by a separator and a full stop links only the URL", () => {
  const text = "https://github.com/openclaw/openclaw/pull/214715 · a69dcade51e1. Without codexPlugins.";
  assert.deepEqual(links(text), [[
    "https://github.com/openclaw/openclaw/pull/214715",
    "https://github.com/openclaw/openclaw/pull/214715",
  ]]);
  assert.equal(joined(text), text);
});

test("sentence punctuation and unmatched closing brackets stay outside the link", () => {
  assert.deepEqual(links("See https://example.com/a."), [["https://example.com/a", "https://example.com/a"]]);
  assert.deepEqual(links("(see https://example.com/a)"), [["https://example.com/a", "https://example.com/a"]]);
  assert.deepEqual(links("https://en.wikipedia.org/wiki/Foo_(bar), next"), [[
    "https://en.wikipedia.org/wiki/Foo_(bar)",
    "https://en.wikipedia.org/wiki/Foo_(bar)",
  ]]);
  assert.equal(joined("(see https://example.com/a)."), "(see https://example.com/a).");
});

test("Markdown links show their label and link to their target", () => {
  const segments = linkSegments("Read [PR #214715](https://github.com/openclaw/openclaw/pull/214715) first.");
  assert.deepEqual(segments, [
    { text: "Read " },
    { text: "PR #214715", href: "https://github.com/openclaw/openclaw/pull/214715" },
    { text: " first." },
  ]);
});

test("several links and plain text keep their order", () => {
  const text = "a https://a.example/x b https://b.example/y c";
  assert.deepEqual(links(text).map(([t]) => t), ["https://a.example/x", "https://b.example/y"]);
  assert.equal(joined(text), text);
});

test("only http and https become links", () => {
  assert.deepEqual(links("javascript:alert(1) data:text/html,x ftp://example.com/f"), []);
  assert.deepEqual(links("[click](javascript:alert(1))"), []);
  assert.equal(safeHref("javascript:alert(1)"), undefined);
  assert.equal(safeHref("https://example.com/a b"), "https://example.com/a%20b");
});

test("text without links is one plain segment, and empty text has none", () => {
  assert.deepEqual(linkSegments("no links here"), [{ text: "no links here" }]);
  assert.deepEqual(linkSegments(""), []);
});

test("adversarial input stays fast", () => {
  const inputs = [
    "https://example.com/" + ")".repeat(47_980),
    "https://example.com/" + ".".repeat(47_980),
    "[".repeat(48_000),
    "[a](https://example.com/" + "(".repeat(47_970),
    "https://a.example/ ".repeat(2_600),
  ];
  for (const text of inputs) {
    const started = performance.now();
    const segments = linkSegments(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `${elapsed.toFixed(0)} ms for ${text.slice(0, 30)}…`);
    assert.equal(segments.map((s) => s.text).join(""), text);
  }
});

test("a long run of closing brackets after a URL is trimmed to the URL", () => {
  const text = "https://example.com/" + ")".repeat(5_000);
  assert.deepEqual(linkSegments(text)[0], { text: "https://example.com/", href: "https://example.com/" });
});
