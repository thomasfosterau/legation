<script lang="ts">
  import { AsyncResult } from "effect/reactivity";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useMutation, useQuery } from "../../index.svelte.js";
  import { SetTodo, TodosByTitle } from "../world.js";

  const { runtime }: { runtime: ClientRuntime } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);
  let title = $state<string | undefined>(undefined);
  const rows = useQuery(TodosByTitle, () => (title === undefined ? undefined : { title }));
  const save = useMutation(SetTodo);

  const ids = $derived(
    AsyncResult.isInitial(rows.current)
      ? "initial"
      : AsyncResult.getOrElse(rows.current, () => [])
          .map((row) => row.id)
          .join(",")
  );
</script>

<p>rows:{ids}</p>
<p>running:{save.isRunning}</p>
<button onclick={() => (title = "classy")}>watch</button>
<button onclick={() => void save({ id: "7", title: "classy" }).catch(() => undefined)}>save</button>
