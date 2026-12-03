<script lang="ts">
  import { untrack } from "svelte";
  import type { Query } from "@thomasfosterau/legation";
  import { AsyncResult } from "effect/reactivity";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useConnection } from "../../index.svelte.js";

  const {
    runtime,
    read,
    pageSize = 2,
  }: { runtime: ClientRuntime; read: Query.Read; pageSize?: number } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);
  // svelte-ignore state_referenced_locally
  const conn = useConnection(() => read, { pageSize });

  const rows = $derived(AsyncResult.getOrElse(conn.current, () => []));
  // Every paging state the connection passed through, consecutive repeats folded.
  let history: Array<string> = $state([]);
  $effect(() => {
    const tag = conn.more._tag;
    untrack(() => {
      if (history.at(-1) !== tag) history.push(tag);
    });
  });
</script>

<button onclick={conn.loadMore}>more</button>
<button onclick={conn.reset}>reset</button>
<p>count:{rows.length}</p>
<p>items:{conn.items.length}/pages:{conn.pages}</p>
<p>more:{conn.more._tag}</p>
<p>hasMore:{conn.hasMore}</p>
<p>error:{conn.more._tag === "Failed" ? conn.more.error._tag : "none"}</p>
<p>history:{history.join(">")}</p>
