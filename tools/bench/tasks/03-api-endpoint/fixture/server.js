import http from "node:http";
import { handle } from "./src/app.js";

const port = Number(process.env.PORT ?? 3005);

http
  .createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":"bad_json"}');
      return;
    }
    const out = await handle(req.method, req.url, body);
    res.writeHead(out.status, { "Content-Type": "application/json" }).end(JSON.stringify(out.body));
  })
  .listen(port, () => console.log(`listening on :${port}`));
