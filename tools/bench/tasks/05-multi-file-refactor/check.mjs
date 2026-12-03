// No trace of the old name; new behaviour through every entry point.
export default function check(ctx) {
  const leftovers = ctx.files().filter((f) => /\.(m?js)$/.test(f) && (ctx.read(f) ?? "").includes("getUserName"));
  if (leftovers.length) return { pass: false, detail: `getUserName still in ${leftovers.join(", ")}` };
  const own = ctx.node(["test.js"]);
  if (own.code !== 0) return { pass: false, detail: `node test.js failed: ${own.out.slice(0, 300)}` };
  const hidden = ctx.hidden(`
    import assert from "node:assert/strict";
    import * as users from "./src/users.js";
    import * as index from "./src/index.js";
    import { greet } from "./src/greet.js";
    import { listAdmins } from "./src/admin/list.js";
    assert.equal(typeof users.formatDisplayName, "function");
    assert.equal(index.formatDisplayName, users.formatDisplayName);
    assert.equal(users.formatDisplayName({ first: "Ada", last: "Lovelace" }), "Ada Lovelace");
    assert.equal(users.formatDisplayName({ first: "Plato" }), "Plato");
    assert.equal(users.formatDisplayName({ first: "Cher", last: "" }), "Cher");
    assert.equal(greet({ first: "Plato" }), "Hello, Plato!");
    assert.deepEqual(listAdmins([{ first: "Prince", role: "admin" }]), ["P   Prince (admin)"]);
  `);
  return hidden.code === 0 ? { pass: true, detail: "renamed everywhere; behaviour correct" } : { pass: false, detail: `hidden test: ${hidden.out.slice(0, 400)}` };
}
