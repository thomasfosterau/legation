<script lang="ts">
  /**
   * Shell
   *
   * The app shell — an admin dashboard over the Northwind collections, with a sync
   * status banner whose offline toggle makes writes queue in the journal.
   *
   * The shell wires the Client runtime into context (ADR-0022): every screen
   * reads through the rune hooks, and the Client's window ledger refcounts the
   * reads, so screens sharing a collection share one subscription.
   *
   * The five screens are five routes: the nav is plain links, SvelteKit renders
   * the match through `{@render children()}`, and the URL is the app's state —
   * reload or deep-link straight into Orders and you land where you left off.
   */
  import { onMount, type Snippet } from "svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import * as Effect from "effect/Effect";
  import * as Fiber from "effect/Fiber";
  import * as Stream from "effect/Stream";
  import { setClientRuntime } from "@thomasfosterau/legation-svelte";
  import { Overlay } from "@thomasfosterau/legation-devtools";
  import type { Transport } from "@thomasfosterau/legation";
  import type { World } from "./sync";

  const TABS = [
    { href: "/products", label: "Products" },
    { href: "/categories", label: "Categories" },
    { href: "/orders", label: "Orders" },
    { href: "/customers", label: "Customers" },
    { href: "/suppliers", label: "Suppliers" },
  ] as const;

  const { world, children }: { world: World; children: Snippet } = $props();

  // The world is a stable singleton the root `load` builds once, so reading it
  // at init — rather than through a closure — is exactly what's wanted here.
  // svelte-ignore state_referenced_locally
  setClientRuntime(world.runtime);

  // Connection status as a rune: the transport's own stream, drained into
  // `$state` for the banner.
  let connection = $state<Transport.ConnectionStatus>("connecting");
  $effect(() => {
    const fiber = Effect.runFork(
      Stream.runForEach(world.connection, (next) => Effect.sync(() => (connection = next)))
    );
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  });

  // The devtools overlay: a launcher in the corner of the page, for as long
  // as the shell is mounted.
  onMount(() => {
    const fiber = Effect.runFork(Effect.scoped(Effect.andThen(Overlay.mount(world.devtools), Effect.never)));
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  });

  const offline = $derived(connection === "disconnected");
</script>

<div class={`banner ${offline ? "offline" : ""}`}>
  <span class="muted">
    legation · Northwind · in-page Server + MemoryBackend ·
    {offline ? "offline — edits queue in the journal" : "online — optimistic + rebase"}
  </span>
  <button onclick={() => void world.setOnline(offline)}>
    {offline ? "Go online" : "Go offline"}
  </button>
</div>

<div class="shell">
  <h1 class="title">Northwind Traders</h1>
  <p class="subtitle">
    A relational admin dashboard — seven collections joined live over the mirror, optimistic edits,
    push/pull/rebase.
  </p>
  <nav class="tabs">
    {#each TABS as tab (tab.href)}
      <a class={`tab ${page.url.pathname === tab.href ? "active" : ""}`} href={resolve(tab.href)}>
        {tab.label}
      </a>
    {/each}
  </nav>

  {@render children()}
</div>
