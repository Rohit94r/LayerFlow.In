import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDiscount, subtotal, total } from "../src/cart.js";

const items = [
  { priceCents: 250, qty: 2 },
  { priceCents: 1000, qty: 1 },
];

test("subtotal adds price x qty", () => {
  assert.equal(subtotal(items), 1500);
});

test("SAVE10 takes 10% off", () => {
  assert.equal(total(items, "SAVE10"), 1350);
});

test("FLAT500 takes 500 off", () => {
  assert.equal(total(items, "FLAT500"), 1000);
});

test("a discount never makes the total negative", () => {
  assert.equal(applyDiscount(300, "FLAT500"), 0);
});

test("codes are case-insensitive and ignore surrounding spaces", () => {
  assert.equal(applyDiscount(1000, " save10 "), 900);
});

test("unknown codes change nothing", () => {
  assert.equal(total(items, "BOGUS"), 1500);
  assert.equal(total(items), 1500);
});
