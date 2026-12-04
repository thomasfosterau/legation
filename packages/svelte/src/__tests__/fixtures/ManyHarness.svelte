<script lang="ts">
  import { AsyncResult } from "effect/reactivity";
  import * as Option from "effect/Option";
  import { setClientRuntime, type ClientRuntime } from "../../index.svelte.js";
  import { useQueryMany } from "../../index.svelte.js";
  import { TodosByTitle } from "../world.js";

  const { runtime }: { runtime: ClientRuntime } = $props();

  // svelte-ignore state_referenced_locally
  setClientRuntime(runtime);
  let titles = $state<ReadonlyArray<string>>(["a", "b", "a"]);
  const many = useQueryMany(TodosByTitle, () => titles.map((title) => ({ title })));

  const show = (result: AsyncResult.AsyncResult<ReadonlyArray<unknown>, unknown>) =>
    AsyncResult.isSuccess(result) ? String(result.value.length) : result._tag;
  const entries = $derived(
    many.current.map((entry) => `${entry.args.title}=${show(entry.result)}`).join(",")
  );
  const got = $derived(
    Option.match(many.current.get({ title: "b" }), {
      onNone: () => "none",
      onSome: (entry) => show(entry.result),
    })
  );
</script>

<button onclick={() => (titles = ["b", "c"])}>swap</button>
<p>entries:{entries}</p>
<p>getB:{got}</p>
