import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify, truncateWords, initials, capitalize } from "../src/text.js";

test("slugify basic", () => {
  assert.equal(slugify("Hello World"), "hello-world");
  assert.equal(slugify("  Héllo,  World! "), "h-llo-world");
  assert.equal(slugify(""), "");
  assert.equal(slugify(null), "");
  assert.equal(slugify(undefined), "");
  assert.equal(slugify("a--b__c"), "a-b-c");
});

test("truncateWords", () => {
  assert.equal(truncateWords("one two three", 2), "one two…");
  assert.equal(truncateWords("one two", 5), "one two");
  assert.equal(truncateWords("  spaced   out  ", 5), "spaced out");
  assert.equal(truncateWords(null, 3), "");
});

test("initials", () => {
  assert.equal(initials("Ana Maria Putri"), "AMP");
  assert.equal(initials("  budi  santoso "), "BS");
  assert.equal(initials(""), "");
  assert.equal(initials(null), "");
});

test("capitalize", () => {
  assert.equal(capitalize("hello"), "Hello");
  assert.equal(capitalize("Hello"), "Hello");
  assert.equal(capitalize(""), "");
  assert.equal(capitalize(null), "");
});
