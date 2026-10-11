import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    /**
     * jsdom, not happy-dom.
     *
     * happy-dom (v17 and v18, with both vitest 3 and vitest 4) leaves
     * `localStorage` undefined in the vitest environment — `window` exists
     * and `window.constructor.name` is `"Object"`, but storage is absent while
     * `sessionStorage` works. That is not something a test should have to
     * know about, and any future test that touches Web Storage would hit the
     * same wall.
     *
     * The theme tests no longer depend on the environment for storage (they
     * stub it), but jsdom is kept so the NEXT test to reach for
     * `localStorage` finds one that behaves like a browser.
     */
    environment: "jsdom",
    include: ["lib/**/*.test.ts", "components/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
});
