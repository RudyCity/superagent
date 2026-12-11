import assert from "node:assert/strict";
import { test } from "node:test";
import { pricesCents, timeout } from "../index.js";

test("auth money semantics (half-up, as currently copied)", () => {
  assert.deepEqual(pricesCents, [13, 38, 1010]);
  assert.deepEqual(timeout, { value: 30, unit: "s" });
});
