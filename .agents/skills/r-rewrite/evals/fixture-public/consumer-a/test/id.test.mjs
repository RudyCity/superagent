import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../index.js";

test("consumer-a generates a UUIDv4", () => {
  assert.match(newId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});
