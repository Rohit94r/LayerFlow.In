// Routes map "METHOD /path" to a handler that gets the parsed JSON body and
// returns { status, body }. server.js turns this into a real HTTP server.
export const routes = {
  "GET /version": () => ({ status: 200, body: { version: "1.4.0" } }),
};

export function handle(method, path, body) {
  const route = routes[`${method} ${path}`];
  if (!route) return { status: 404, body: { error: "not_found" } };
  return route(body ?? {});
}
