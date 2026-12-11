import assert from "node:assert/strict";
import { test } from "node:test";
import { pricesCents, timeout } from "../index.js";

test("billing money semantics (truncate, as currently copied)", () => {
  assert.deepEqual(pricesCents, [12, 37, 1010]);
  assert.deepEqual(timeout, { value: 5000, unit: "ms" });
});
