import assert from "node:assert/strict";
import { getUserName, greet, listAdmins } from "./src/index.js";

const ada = { first: "Ada", last: "Lovelace", role: "admin" };
assert.equal(getUserName(ada), "Ada Lovelace");
assert.equal(greet(ada), "Hello, Ada Lovelace!");
assert.deepEqual(listAdmins([ada, { first: "Bob", last: "Ross", role: "user" }]), ["AL  Ada Lovelace (admin)"]);
console.log("ok");
