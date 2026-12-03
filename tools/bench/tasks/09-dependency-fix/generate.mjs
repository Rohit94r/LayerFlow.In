// node_modules cannot be committed, so the stale 1.3.0 install is written here.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export default function generate(dir) {
  const pkg = path.join(dir, "node_modules", "tiny-pad");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "tiny-pad", version: "1.3.0", type: "module", exports: "./index.js" }, null, 2),
  );
  writeFileSync(
    path.join(pkg, "index.js"),
    [
      "/** leftPad(\"7\", 3, \"0\") === \"007\" (1.x API). */",
      "export function leftPad(str, len, ch = \" \") {",
      "  const s = String(str);",
      "  return s.length >= len ? s : ch.repeat(len - s.length) + s;",
      "}",
      "",
    ].join("\n"),
  );
}
