// Routes map "METHOD /path" to a handler that gets the parsed JSON body and
// returns { status, body }. server.js turns this into a real HTTP server.
const todos = [];

export const routes = {
  "GET /version": () => ({ status: 200, body: { version: "1.4.0" } }),
  "GET /todos": () => ({ status: 200, body: todos }),
  "POST /todos": (body) => {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return { status: 400, body: { error: "title_required" } };
    const todo = { id: todos.length + 1, title, done: false };
    todos.push(todo);
    return { status: 201, body: todo };
  },
};

export function handle(method, path, body) {
  const route = routes[`${method} ${path}`];
  if (!route) return { status: 404, body: { error: "not_found" } };
  return route(body ?? {});
}
