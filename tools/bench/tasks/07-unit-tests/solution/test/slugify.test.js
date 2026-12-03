import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "../src/slugify.js";

test("lowercases", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("collapses spaces and punctuation into one hyphen", () => {
  assert.equal(slugify("a  --  b!!c"), "a-b-c");
});

test("removes accents", () => {
  assert.equal(slugify("Crème brûlée"), "creme-brulee");
});

test("trims leading and trailing hyphens", () => {
  assert.equal(slugify("  --Hello--  "), "hello");
});

test("limits to 60 characters without a trailing hyphen", () => {
  const out = slugify(`${"a".repeat(59)} bbbb`);
  assert.equal(out, "a".repeat(59));
  assert.ok(slugify("word ".repeat(30)).length <= 60);
});

test("empty input gives an empty string", () => {
  assert.equal(slugify(""), "");
});
