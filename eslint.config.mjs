import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      // TanStack Table and React Hook Form expose APIs flagged by this rule,
      // but these are intentional in this codebase.
      "react-hooks/incompatible-library": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Local agent skills/templates should not affect app lint.
    ".agents/**",
    // Agent worktrees are separate checkouts with their own lint run.
    ".claude/**",
  ]),
]);

export default eslintConfig;
