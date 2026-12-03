<script lang="ts">
  /**
   * Shell
   *
   * Wires a built world into context for the whole route tree: the Client
   * runtime (the rune hooks read it from there, ADR-0022), the demo controls
   * and the undo manager.
   */
  import type { Snippet } from "svelte";
  import { setClientRuntime } from "@thomasfosterau/legation-svelte";
  import { setDemo, setUndo } from "./demo.svelte.js";
  import type { World } from "./sync";

  const { world, children }: { world: World; children: Snippet } = $props();

  // The world is a stable singleton the root `load` builds once, so reading it
  // at init — rather than through a closure — is exactly what's wanted here.
  // svelte-ignore state_referenced_locally
  setClientRuntime(world.runtime);
  // svelte-ignore state_referenced_locally
  setDemo(world.demo);
  // svelte-ignore state_referenced_locally
  setUndo(world.undo);
</script>

{@render children()}
