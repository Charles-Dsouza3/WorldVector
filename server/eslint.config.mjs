import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }] } },
  { files: ["test/**/*.mjs", "eval/**/*.mjs"], languageOptions: { globals: {
    process: "readonly", fetch: "readonly", AbortSignal: "readonly", console: "readonly", URL: "readonly", setTimeout: "readonly",
  } } },
);


