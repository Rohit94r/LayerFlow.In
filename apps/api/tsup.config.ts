import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/worker.ts"],
  format: ["esm"],
  target: "node22",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // Workspace packages ship TS source, so they must be bundled (not left external).
  noExternal: ["@layerflow/contracts", "@layerflow/model-registry"],
  // playwright has to stay out of the bundle.
  //
  // tsup externalises `dependencies` by default, but playwright is a
  // *devDependency* (only the server-side PDF export needs it), so esbuild
  // tried to inline it — and died on playwright-core's optional
  // `chromium-bidi/...` requires, which pnpm does not hoist. That broke
  // `pnpm --filter @layerflow/api build` and with it the whole API image.
  //
  // Leaving it external is also what we want: render.ts imports it lazily
  // inside a try/catch, and the runtime stage copies the full node_modules
  // plus the browser binary, so it resolves at run time.
  external: ["playwright", "playwright-core"],
});
