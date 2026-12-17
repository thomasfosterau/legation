<script lang="ts">
  import type { Related } from "@thomasfosterau/legation/internal";
  import { Aggregate } from "@thomasfosterau/legation";
  import { AsyncResult } from "effect/reactivity";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useAggregate, useQuery } from "../../index.svelte.js";

  const {
    runtime,
    initial,
  }: {
    runtime: ClientRuntime;
    initial?: ReadonlyArray<Related.RelatedRow>;
  } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);

  // The hook's read thunk reads reactive state: flipping `title` must
  // re-subscribe the query (the store API cannot do this).
  let title = $state("match");
  // svelte-ignore state_referenced_locally
  const rows = useQuery(
    () => ({ collection: "todos", where: { title } }),
    initial !== undefined ? { initial } : undefined
  );
  const count = useAggregate(() => ({ collection: "todos" }), Aggregate.count);

  const current = $derived(AsyncResult.getOrElse(rows.current, () => []));
</script>

<button onclick={() => (title = "other")}>switch</button>
<ul>
  {#each current as row (row.id)}
    <li>row:{(row.value as { title: string }).title}</li>
  {/each}
</ul>
<p>state:{rows.current._tag}{rows.current.waiting ? ":waiting" : ""}</p>
<p>count:{AsyncResult.getOrElse(count.current, () => "none")}</p>
