<script lang="ts">
  import { page as kitPage } from "$app/state";
  import { resolve } from "$app/paths";
  import { useAggregateGrouped, useQuery } from "@thomasfosterau/legation-svelte";
  import { AsyncResult } from "effect/reactivity";
  import { Aggregate, type Client, Hydration, type Query } from "@thomasfosterau/legation";
  import {
    allCategories,
    allVariants,
    CATALOG_PAGE_SIZE,
    nodes,
    productPage,
  } from "../lib/domain.js";
  import { categoryRows, productRows, variantRows } from "../lib/rows.js";

  const { data } = $props();

  // The category filter and the cursor live in the URL (`?category=`,
  // `?after=`): links keep the no-JS tier working, SPA navigation makes the
  // same links reactive inputs for the live hooks, so both tiers page the
  // one read. Search is enhanced-tier state.
  const categoryId = $derived(kitPage.url.searchParams.get("category") ?? undefined);
  const cursor = $derived(kitPage.url.searchParams.get("after") ?? undefined);
  let search = $state("");

  /** The catalog query of a page: the current category, at `after`. */
  const pageQuery = (after?: string) => {
    const params = new URLSearchParams();
    if (categoryId !== undefined) params.set("category", categoryId);
    if (after !== undefined) params.set("after", after);
    return params.toString();
  };
  const PAGE = CATALOG_PAGE_SIZE;

  // First paint from the layout's SSR snapshot when there is one: the
  // shell's rows, projected onto each read locally (`Hydration.rowsFor`), the
  // same rows the worker's replica is hydrated with — so the server markup,
  // the first client render and the replica agree. Without one (the sync
  // server could not render it), the universal load's JSON:API documents
  // seed instead; the load stays either way, as the no-JS tier's cursor and
  // the façade's plain-`fetch` demonstration (ADR-0029).
  // svelte-ignore state_referenced_locally
  const snapshot = data.snapshot;
  const seededFrom = snapshot === undefined ? "jsonapi" : "snapshot";
  // A seed is typed by its read, as the hook that takes it types its rows.
  const seed = <const R extends Query.Read>(
    read: R & Query.Validate<typeof nodes, R>,
    fallback: ReadonlyArray<Hydration.SeedRow<Client.ResolvedRow<R, typeof nodes>["value"]>>
  ) =>
    snapshot === undefined ? fallback : Hydration.rowsFor<typeof nodes, R>(snapshot, nodes, read);

  // svelte-ignore state_referenced_locally
  const productsQuery = useQuery(() => productPage({ categoryId, cursor, limit: PAGE }), {
    // The load fetched exactly this read (the first page, at its canonical
    // URL), so the seed is the window.
    initial: seed(productPage({ categoryId, cursor, limit: PAGE }), productRows(data.products)),
  });
  // svelte-ignore state_referenced_locally
  const categoriesQuery = useQuery(() => allCategories, {
    initial: seed(allCategories, categoryRows(data.categories)),
  });
  // Grouped live aggregate: per-product stock from the variants the engine
  // has synced — the "out of stock" badges update as orders decrement stock.
  // svelte-ignore state_referenced_locally
  const stock = useAggregateGrouped(() => allVariants, Aggregate.sum("stock"), "productId", {
    initial: seed(allVariants, variantRows(data.variants)).reduce<Record<string, number>>((sums, row) => {
      sums[row.value.productId] = (sums[row.value.productId] ?? 0) + row.value.stock;
      return sums;
    }, {}),
  });

  const products = $derived.by(async () => {
    // Read reactive inputs BEFORE the first await (Svelte tracks sync reads).
    const needle = search.trim().toLowerCase();
    const rows = await productsQuery.promise;
    return rows
      .map((row) => row.value)
      .filter((product) => needle === "" || product.name.toLowerCase().includes(needle));
  });
  const stockOf = $derived(AsyncResult.getOrElse(stock.current, () => ({})) as Record<string, number>);
</script>

<h1>Catalog</h1>

<svelte:boundary>
  <p>
    <a href={resolve("/")}>All</a>
    {#each await categoriesQuery.promise as row (row.id)}
      {@const category = row.value}
      <a href={resolve(`/?category=${category.id}`)}>{category.name}</a>
    {/each}
    <input placeholder="Search…" bind:value={search} />
  </p>

  <ul data-seed={seededFrom}>
    {#each await products as product (product.id)}
      <li>
        <a href={resolve("/product/[id]", { id: product.id })}>{product.name}</a>
        — ${(product.priceCents / 100).toFixed(2)}
        {#if (stockOf[product.id] ?? 1) <= 0}<em> (out of stock)</em>{/if}
      </li>
    {/each}
  </ul>

  <!-- Plain links: the no-JS visitor pages the same read, one window on. -->
  <p>
    {#if cursor !== undefined}
      {@const query = pageQuery()}
      <a href={resolve(query === "" ? "/" : `/?${query}`)}>First page</a>
    {/if}
    {#if data.nextCursor !== undefined}
      {@const query = pageQuery(data.nextCursor)}
      <a href={resolve(`/?${query}`)}>Next page</a>
    {/if}
  </p>
</svelte:boundary>
