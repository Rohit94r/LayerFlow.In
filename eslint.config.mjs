import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Effect-based data loading is intentional (React's supported pattern for
    // client components). The react-hooks heuristic rules flag these; keep them
    // as warnings, not CI-blocking errors.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  {
    // Legacy backend/package code predates this rebuild and is not owned by
    // the current frontend scope — keep it covered but non-blocking.
    files: ["apps/**", "packages/**"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // Frozen code: the test suites that exercise grand-tour features
    // (memory/rag/team/mcp/runs). Kept in git, NOT actively shipped — silence
    // the type-hygiene rules there so the live wedge (gateway, budgets, keys,
    // reports, notifications, billing, workspace + their tests) is lint-clean
    // while the rest stays tooled.
    //
    // The legacy/ directories that used to be listed here were removed when
    // their live modules were promoted to real domains. Their tests moved into
    // apps/api/src/test/ and are listed below.
    files: [
      // Phase 2 job tests assert against freshly-added HTTP routes whose
      // response shape is not in contracts yet. `as any` on a parsed body is
      // the honest expression of that; the DTO schemas are the follow-up.
      "apps/api/src/test/jobs.test.ts",
      "apps/api/src/test/jobs-wiring.test.ts",
      "apps/api/src/test/orchestration-api.test.ts",
      "apps/api/src/test/blackboard-surface.test.ts",
      // Live smoke harness: it shells out to a running server and asserts on
      // loosely-typed JSON, so `any` is the honest expression of that.
      "apps/api/src/test/smoke-*.ts",
      "apps/api/src/test/memory-search.test.ts",
      "apps/api/src/test/rag-reindex.test.ts",
      "apps/api/src/test/runs-intelligence.test.ts",
      "apps/api/src/test/team.test.ts",
      "apps/api/src/test/mcp.test.ts",
      "apps/api/src/test/integration.test.ts",
      "apps/api/src/test/e2e-chat-flow.test.ts",
      "apps/api/src/test/multi-model.test.ts",
      "apps/api/scripts/form-filler.ts",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "coverage/**",
    "node_modules/**",
    "next-env.d.ts",
    "apps/web/.next/**",
    "apps/web/node_modules/**",
    "apps/web/next-env.d.ts",
    "apps/api/.next/**",
    "apps/api/dist/**",
    "apps/api/build/**",
    "apps/api/node_modules/**",
  ]),
]);
