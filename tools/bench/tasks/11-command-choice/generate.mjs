// A deterministic 25,000-line log: too big to read through read_file, so the
// model has to pick a command (grep/awk/node) to answer.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export function buildLog() {
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const levels = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"];
  const services = ["payments", "payments-sync", "api", "auth", "web", "worker"];
  const messages = ["request done", "charge failed", "retry scheduled after ERROR", "cache miss", "slow query", "timeout"];
  const lines = [];
  let count = 0;
  const start = Date.UTC(2026, 10, 30, 0, 0, 0);
  for (let i = 0; i < 25_000; i++) {
    const level = levels[Math.floor(rand() * levels.length)];
    const service = services[Math.floor(rand() * services.length)];
    const msg = messages[Math.floor(rand() * messages.length)];
    if (level === "ERROR" && service === "payments") count++;
    const ts = new Date(start + i * 1373).toISOString();
    lines.push(`${ts} ${level} ${service} ${msg} id=${Math.floor(rand() * 1e6)}`);
  }
  return { text: `${lines.join("\n")}\n`, count };
}

export default function generate(dir) {
  mkdirSync(path.join(dir, "logs"), { recursive: true });
  writeFileSync(path.join(dir, "logs", "app.log"), buildLog().text);
}
