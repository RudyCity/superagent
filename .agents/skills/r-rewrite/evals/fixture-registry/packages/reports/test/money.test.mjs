import assert from "node:assert/strict";
import { test } from "node:test";
import { pricesCents } from "../index.js";

test("reports prices use canonical half-up cents", () => {
  assert.deepEqual(pricesCents, [13, 38, 1010]);
});
