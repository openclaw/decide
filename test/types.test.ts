import assert from "node:assert/strict";
import { test } from "node:test";
import { UNDO_WINDOW_MS } from "../src/types.js";

test("undo window is four seconds", () => {
  assert.equal(UNDO_WINDOW_MS, 4_000);
});
