/**
 * Ambient module declaration so `tsc` (tsconfig.check.json) can type the
 * `.svelte` fixture imports in these tests. Props stay untyped at this
 * boundary; `vp run check:svelte` checks the fixtures themselves.
 */
declare module "*.svelte" {
  import type { Component } from "svelte";
  const component: Component<Record<string, unknown>>;
  export default component;
}
