import http from "node:http";
import { config } from "./config.js";

http
  .createServer((req, res) => {
    if (req.url === "/health") return res.end("ok");
    res.writeHead(404).end();
  })
  .listen(config.port, () => console.log(`invoice-service on :${config.port}`));
