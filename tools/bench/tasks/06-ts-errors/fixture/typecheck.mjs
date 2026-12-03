// Type-check src/ with the TypeScript compiler API (no npm install needed:
// the benchmark passes the compiler's path in TYPESCRIPT_PATH).
import path from "node:path";
import { pathToFileURL } from "node:url";

if (!process.env.TYPESCRIPT_PATH) {
  console.error("TYPESCRIPT_PATH is not set");
  process.exit(2);
}
const ts = (await import(pathToFileURL(process.env.TYPESCRIPT_PATH).href)).default;
const configPath = path.resolve("tsconfig.json");
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configPath));
const program = ts.createProgram(parsed.fileNames, parsed.options);
const diagnostics = ts.getPreEmitDiagnostics(program);
for (const d of diagnostics) {
  const where = d.file ? `${path.relative(".", d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}` : "";
  console.log(`${where} error TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
}
console.log(diagnostics.length ? `${diagnostics.length} error(s)` : "no errors");
process.exitCode = diagnostics.length ? 1 : 0;
