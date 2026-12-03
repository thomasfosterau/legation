<script lang="ts">
  /**
   * Root layout
   *
   * Waits for the world, then hands it to the shell, which wires it into
   * context. The world holds the durable storage for one tab at a time, so
   * while another tab has this demo open, this one shows the notice below.
   */
  import Shell from "#lib/Shell.svelte";
  import "../app.css";

  const { data, children } = $props();
</script>

{#await data.world}
  <div class="app">
    <p class="subtitle">
      Starting… The demo keeps its data in one tab at a time: if it is open in another tab, it
      starts here once that tab closes.
    </p>
  </div>
{:then world}
  <Shell {world}>{@render children()}</Shell>
{:catch error}
  <div class="app"><p class="subtitle">The demo could not start: {String(error)}</p></div>
{/await}
