import assert from "node:assert/strict";
import { handle } from "./src/app.js";

const v = await handle("GET", "/version");
assert.equal(v.status, 200);
assert.equal(v.body.version, "1.4.0");

assert.equal((await handle("GET", "/nope")).status, 404);

const created = await handle("POST", "/todos", { title: " Buy milk " });
assert.equal(created.status, 201);
assert.deepEqual(created.body, { id: 1, title: "Buy milk", done: false });
assert.equal((await handle("POST", "/todos", { title: "" })).status, 400);
const list = await handle("GET", "/todos");
assert.equal(list.status, 200);
assert.equal(list.body.length, 1);
console.log("ok");
