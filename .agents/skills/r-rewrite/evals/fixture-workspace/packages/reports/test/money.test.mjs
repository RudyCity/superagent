import assert from "node:assert/strict";
import { test } from "node:test";
import { pricesCents, timeout } from "../index.js";

test("reports money semantics (bankers, as currently copied)", () => {
  assert.deepEqual(pricesCents, [12, 38, 1010]);
  assert.deepEqual(timeout, { value: 3000, unit: "ms?" });
});
