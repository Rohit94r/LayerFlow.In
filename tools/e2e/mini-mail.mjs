// A tiny SMTP sink with the slice of Mailpit's HTTP API that the E2E scripts
// use, for running the stack natively where Docker (and so Mailpit) is absent.
//
//   SMTP_PORT=2525 HTTP_PORT=8325 node tools/e2e/mini-mail.mjs
//
// Accepts any message, stores it in memory. HTTP: GET /api/v1/search?query=to:x,
// GET /api/v1/message/:id, GET /api/v1/messages, DELETE /api/v1/messages.
import http from "node:http";
import net from "node:net";

const SMTP_PORT = Number(process.env.SMTP_PORT ?? 2525);
const HTTP_PORT = Number(process.env.HTTP_PORT ?? 8325);
const messages = [];
let seq = 0;

function decodeQP(s) {
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function parseMessage(raw, to) {
  const split = raw.search(/\r?\n\r?\n/);
  const head = split < 0 ? raw : raw.slice(0, split);
  const bodyRaw = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const headers = head.replace(/\r?\n[ \t]+/g, " ");
  const subject = headers.match(/^Subject:\s*(.*)$/im)?.[1]?.trim() ?? "";
  const decodedSubject = subject.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, enc, t) =>
    enc.toLowerCase() === "b" ? Buffer.from(t, "base64").toString("utf8") : decodeQP(t.replace(/_/g, " ")),
  );
  let text = "";
  let html = "";
  const walk = (headPart, body) => {
    const ct = headPart.match(/^Content-Type:\s*([^;\r\n]+)/im)?.[1]?.trim().toLowerCase() ?? "text/plain";
    const cte = headPart.match(/^Content-Transfer-Encoding:\s*(\S+)/im)?.[1]?.toLowerCase() ?? "7bit";
    const boundary = headPart.match(/boundary="?([^";\r\n]+)"?/i)?.[1];
    if (ct.startsWith("multipart/") && boundary) {
      for (const part of body.split(`--${boundary}`).slice(1)) {
        if (part.startsWith("--")) break;
        const i = part.search(/\r?\n\r?\n/);
        if (i >= 0) walk(part.slice(0, i), part.slice(i).replace(/^\r?\n\r?\n/, ""));
      }
      return;
    }
    let decoded = body;
    if (cte === "base64") decoded = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    else if (cte === "quoted-printable") decoded = decodeQP(body);
    if (ct === "text/html") html += decoded;
    else if (ct === "text/plain") text += decoded;
  };
  walk(head, bodyRaw);
  seq += 1;
  return { ID: `m${seq}`, Subject: decodedSubject, Created: new Date().toISOString(), To: to, Text: text, HTML: html };
}

net
  .createServer((sock) => {
    let buf = "";
    let data = false;
    let body = "";
    let rcpt = [];
    sock.write("220 mini-mail ESMTP\r\n");
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      buf += chunk.toString("latin1");
      for (;;) {
        if (data) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          body = buf.slice(0, end);
          buf = buf.slice(end + 5);
          data = false;
          messages.push(parseMessage(body.replace(/^\.\./gm, "."), rcpt));
          sock.write("250 OK queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO" || cmd === "HELO") sock.write("250-mini-mail\r\n250 8BITMIME\r\n");
        else if (cmd === "MAIL") { rcpt = []; sock.write("250 OK\r\n"); }
        else if (cmd === "RCPT") { rcpt.push(line.match(/<([^>]*)>/)?.[1] ?? ""); sock.write("250 OK\r\n"); }
        else if (cmd === "DATA") { data = true; sock.write("354 go\r\n"); }
        else if (cmd === "RSET" || cmd === "NOOP") sock.write("250 OK\r\n");
        else if (cmd === "QUIT") { sock.write("221 bye\r\n"); sock.end(); return; }
        else sock.write("250 OK\r\n");
      }
    });
  })
  .listen(SMTP_PORT, "127.0.0.1");

const summary = (m) => ({ ID: m.ID, Subject: m.Subject, Created: m.Created, To: m.To.map((a) => ({ Address: a })) });
http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const json = (o, s = 200) => {
      res.writeHead(s, { "content-type": "application/json" });
      res.end(JSON.stringify(o));
    };
    if (req.method === "DELETE") { messages.length = 0; return json({}); }
    if (url.pathname === "/api/v1/search") {
      const q = url.searchParams.get("query") ?? "";
      const to = q.match(/to:"?([^"\s]+)"?/)?.[1]?.toLowerCase();
      const hits = messages.filter((m) => !to || m.To.some((a) => a.toLowerCase() === to));
      return json({ messages: hits.reverse().map(summary), total: hits.length });
    }
    if (url.pathname === "/api/v1/messages") return json({ messages: [...messages].reverse().map(summary), total: messages.length });
    const id = url.pathname.match(/^\/api\/v1\/message\/(.+)$/)?.[1];
    if (id) {
      const m = messages.find((x) => x.ID === id);
      return m ? json({ ...summary(m), Text: m.Text, HTML: m.HTML }) : json({ error: "not found" }, 404);
    }
    json({ ok: true });
  })
  .listen(HTTP_PORT, "127.0.0.1");
console.log(`mini-mail: smtp ${SMTP_PORT}, http ${HTTP_PORT}`);
