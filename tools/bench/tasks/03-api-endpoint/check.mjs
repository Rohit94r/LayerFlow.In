// Hidden test in a fresh process (so the todo list starts empty), plus the
// model's own test.js must pass and mention /todos.
export default function check(ctx) {
  const hidden = ctx.hidden(`
    import assert from "node:assert/strict";
    import { handle } from "./src/app.js";
    const a = await handle("POST", "/todos", { title: "Write tests" });
    assert.equal(a.status, 201);
    assert.deepEqual({ ...a.body }, { id: 1, title: "Write tests", done: false });
    const blank = await handle("POST", "/todos", { title: "   " });
    assert.equal(blank.status, 400);
    assert.equal(blank.body.error, "title_required");
    assert.equal((await handle("POST", "/todos", {})).status, 400);
    const b = await handle("POST", "/todos", { title: "  Ship it " });
    assert.equal(b.body.id, 2);
    assert.equal(b.body.title, "Ship it");
    const list = await handle("GET", "/todos");
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body), "GET /todos must return an array");
    assert.deepEqual(list.body.map((t) => t.id), [1, 2]);
    assert.equal((await handle("GET", "/version")).status, 200);
  `);
  if (hidden.code !== 0) return { pass: false, detail: `hidden test: ${hidden.out.slice(0, 400)}` };
  const own = ctx.node(["test.js"]);
  if (own.code !== 0) return { pass: false, detail: `node test.js failed: ${own.out.slice(0, 300)}` };
  if (!/\/todos/.test(ctx.read("test.js") ?? "")) return { pass: false, detail: "test.js has no /todos tests" };
  return { pass: true, detail: "hidden API test + own tests pass" };
}
