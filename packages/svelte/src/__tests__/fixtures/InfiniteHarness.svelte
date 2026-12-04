<script lang="ts">
  import { untrack } from "svelte";
  import { AsyncResult } from "effect/reactivity";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useQuery } from "../../index.svelte.js";
  import { PagedTodos } from "../world.js";

  const { runtime }: { runtime: ClientRuntime } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);
  const list = useQuery(PagedTodos, () => ({}));

  const data = $derived(AsyncResult.isSuccess(list.current) ? list.current.value : undefined);
  const tag = $derived(data?.more._tag ?? "none");
  // Every paging state the list passed through, consecutive repeats folded.
  let history: Array<string> = $state([]);
  $effect(() => {
    const now = tag;
    untrack(() => {
      if (history.at(-1) !== now) history.push(now);
    });
  });
</script>

<button onclick={list.loadMore}>more</button>
<button onclick={list.reset}>reset</button>
<p>items:{data?.items.length ?? 0}/pages:{data?.pages.length ?? 0}</p>
<p>more:{tag}</p>
<p>error:{data?.more._tag === "Failed" ? data.more.error._tag : "none"}</p>
<p>history:{history.join(">")}</p>
