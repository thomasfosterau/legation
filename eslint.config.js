import tsParser from "@typescript-eslint/parser";
import svelte from "eslint-plugin-svelte";
import svelteParser from "svelte-eslint-parser";

export default [
  {
    ignores: [
      "**/build/**",
      "**/dist/**",
      "**/.svelte-check/**",
      "**/.svelte-kit/**",
      "coverage/**",
    ],
  },
  ...svelte.configs.recommended,
  {
    files: ["**/*.svelte"],
    languageOptions: {
      parser: svelteParser,
      parserOptions: { parser: tsParser },
    },
  },
];
