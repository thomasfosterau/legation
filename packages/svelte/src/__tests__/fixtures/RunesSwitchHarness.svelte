<script lang="ts">
  import { AsyncResult } from "effect/reactivity";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useQuery } from "../../index.svelte.js";

  const {
    runtime,
    dropPrevious = false,
    debounce = "0 millis",
  }: { runtime: ClientRuntime; dropPrevious?: boolean; debounce?: `${number} millis` } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);
  let authorId = $state("u1");
  // svelte-ignore state_referenced_locally
  const todos = useQuery(() => ({ collection: "todos", where: { authorId }, order: ["id"] }), {
    dropPrevious,
    debounce,
  });

  const rows = $derived(AsyncResult.getOrElse(todos.current, () => []));
  const queryState = $derived(
    AsyncResult.isInitial(todos.current)
      ? "initial"
      : AsyncResult.isSuccess(todos.current)
        ? todos.current.waiting
          ? "waiting"
          : "success"
        : "failure"
  );
</script>

<button onclick={() => (authorId = "u1")}>u1</button>
<button onclick={() => (authorId = "u2")}>u2</button>
<button onclick={() => (authorId = "u3")}>u3</button>
<p>
  titles:[{#each rows as row, index (row.id)}
    {index > 0 ? "," : ""}{(row.value as { title: string }).title}
  {/each}]
</p>
<p>state:{queryState}</p>
