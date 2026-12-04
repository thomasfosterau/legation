<script lang="ts">
  /**
   * The activity log's entries, newest first: each its number, kind and the
   * entry that caused it.
   */
  import type { ActivityLog } from "@thomasfosterau/legation";

  const { entries }: { entries: ReadonlyArray<ActivityLog.Entry> } = $props();
  const newestFirst = $derived(entries.toReversed());
</script>

<section>
  <h3>Activity log</h3>
  <ol reversed>
    {#each newestFirst as entry (entry.seq)}
      <li>
        #{entry.seq} <strong>{entry._tag}</strong>
        {#if entry.cause !== undefined}(from #{entry.cause}){/if}
      </li>
    {/each}
  </ol>
</section>
