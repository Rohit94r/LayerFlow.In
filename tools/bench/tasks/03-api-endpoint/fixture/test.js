import assert from "node:assert/strict";
import { handle } from "./src/app.js";

const v = await handle("GET", "/version");
assert.equal(v.status, 200);
assert.equal(v.body.version, "1.4.0");

assert.equal((await handle("GET", "/nope")).status, 404);
console.log("ok");
