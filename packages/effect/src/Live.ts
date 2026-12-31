/**
 * Live
 *
 * effect-ext's `Dataflow` over live reads: each source is a stream of row
 * pages (what `Client.observe` returns), and each new page steps the dataflow
 * with only the rows that changed. A dataflow sees only the rows its reads
 * hold and never widens what syncs (ADR-0027).
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import type * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";
import * as Dataflow from "@thomasfosterau/effect-ext/Dataflow";

/** One row of a page: `Client.observe`'s rows are these. */
export interface Row<A> {
  readonly id: string;
  readonly value: A;
}

/** A live source: a stream of whole pages, the current one first. */
export type Source<A, E, R> = Stream.Stream<ReadonlyArray<Row<A>>, E, R>;

/** Named sources, for {@link changes} and {@link rows}. */
export type Sources = { readonly [name: string]: Source<unknown, unknown, unknown> };

/** The record a source's rows hold: the row's value, without its id wrapper or related rows. */
export type RecordOf<S> = S extends Source<infer A, infer _E, infer _R> ? A : never;

/** Each source as a dataflow collection of its records. */
export type Collections<S extends Sources> = {
  readonly [K in keyof S]: Dataflow.Collection<RecordOf<S[K]>>;
};

type ErrorOf<S extends Sources> = Stream.Error<S[keyof S]>;
type ContextOf<S extends Sources> = Stream.Services<S[keyof S]>;

type Known = ReadonlyMap<string, unknown>;

const noRows: Known = new Map();

/** The changes from one page to the next, by row id; a row whose value is the same object is unchanged. */
const pageChanges = (
  input: Dataflow.Input<unknown>,
  before: Known,
  after: Known
): ReadonlyArray<Dataflow.Change> => [
  ...Array.flatMap(Array.fromIterable(before), ([id, value]) =>
    after.has(id) && after.get(id) === value ? [] : [Dataflow.remove(input, value)]
  ),
  ...Array.flatMap(Array.fromIterable(after), ([id, value]) =>
    before.has(id) && before.get(id) === value ? [] : [Dataflow.insert(input, value)]
  ),
];

interface State {
  /** Each source's last page, by row id; a source yet to emit has none. */
  readonly pages: ReadonlyMap<string, Known>;
  /** Changes held until every source has emitted. */
  readonly held: ReadonlyArray<Dataflow.Change>;
}

/** {@link changes} before its types tie each input to its source's rows. */
const run = (
  sources: Sources,
  build: (collections: any) => Dataflow.Collection<any>
): Stream.Stream<ReadonlyArray<Dataflow.Update<any>>, any, any> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const inputs = Record.map(sources, () => Dataflow.input<unknown>());
      const flow = yield* Dataflow.make({ out: build(inputs) });

      const count = Record.size(sources);
      const pages = Array.map(Record.toEntries(sources), ([name, source]) =>
        Stream.map(source, (page) => ({
          name,
          page: new Map(Array.map(page, (row) => [row.id, row.value] as const)),
        }))
      );
      return Stream.mergeAll(pages, { concurrency: "unbounded" }).pipe(
        Stream.mapAccumEffect(
          (): State => ({ pages: new Map(), held: [] }),
          (state, { name, page }) =>
            Effect.gen(function* () {
              const input = inputs[name];
              const stepped =
                input === undefined
                  ? []
                  : pageChanges(input, state.pages.get(name) ?? noRows, page);
              const next = new Map(state.pages).set(name, page);
              const held = [...state.held, ...stepped];
              if (next.size < count) return [{ pages: next, held }, []] as const;
              const { out } = yield* Dataflow.step(flow, held);

              const loaded = state.pages.size === count;
              return [
                { pages: next, held: [] },
                loaded && Array.isReadonlyArrayEmpty(out) ? [] : [out],
              ] as const;
            })
        )
      );
    })
  );

/**
 * The changes to the collection `build` makes from `sources`, one batch per
 * page that changes it. The first batch comes once every source has emitted,
 * so a join never shows a side that has not loaded as empty; it is emitted
 * even when it holds nothing.
 */
export const changes: <const S extends Sources, A>(
  sources: S,
  build: (collections: Collections<S>) => Dataflow.Collection<A>
) => Stream.Stream<ReadonlyArray<Dataflow.Update<A>>, ErrorOf<S>, ContextOf<S>> = run;

/** The first index of `sorted` whose record comes after `record`. */
const upperBound = <A>(
  sorted: ReadonlyArray<A>,
  order: Order.Order<A>,
  record: A,
  low = 0,
  high = sorted.length
): number => {
  if (low >= high) return low;
  const middle = (low + high) >>> 1;
  const at = sorted[middle];
  return at !== undefined && order(at, record) <= 0
    ? upperBound(sorted, order, record, middle + 1, high)
    : upperBound(sorted, order, record, low, middle);
};

/** `page` with `batch` applied: retracted copies dropped, inserted ones placed by `order`. */
const applyBatch = <A>(
  page: ReadonlyArray<A>,
  batch: ReadonlyArray<Dataflow.Update<A>>,
  order: Option.Option<Order.Order<A>>
): ReadonlyArray<A> => {
  const retracted = MutableHashMap.fromIterable(
    Array.flatMap(batch, ([record, diff]) => (diff < 0 ? [[record, -diff] as const] : []))
  );
  const kept = MutableHashMap.isEmpty(retracted)
    ? [...page]
    : Array.filter(page, (record) => {
        const copies = Option.getOrElse(MutableHashMap.get(retracted, record), () => 0);
        if (copies > 0) MutableHashMap.set(retracted, record, copies - 1);
        return copies === 0;
      });
  Array.forEach(batch, ([record, diff]) => {
    if (diff <= 0) return;
    const at = Option.match(order, {
      onNone: () => kept.length,
      onSome: (by) => upperBound(kept, by, record),
    });
    kept.splice(at, 0, ...Array.makeBy(diff, () => record));
  });
  return kept;
};

/** Options for {@link rows}. */
export interface RowsOptions<A> {
  /**
   * The order of each page: `Query.toOrder(query.sort)`, or any other. A
   * collection has no order of its own, even one `Dataflow.query` windows, so
   * without this a page is in arrival order.
   */
  readonly order?: Order.Order<A>;
}

/**
 * The records of the collection `build` makes from `sources`: the current
 * page once every source has emitted, then a new page on each change.
 *
 * @example
 * ```ts
 * import { Live } from "@thomasfosterau/legation";
 * import * as Dataflow from "@thomasfosterau/effect-ext/Dataflow";
 * import { pipe } from "effect/Function";
 * import * as Stream from "effect/Stream";
 *
 * interface Todo { readonly id: string; readonly listId: string }
 * interface List { readonly id: string; readonly name: string }
 * // In an app these are `client.observe(read)`.
 * const todos = Stream.make([{ id: "t1", value: { id: "t1", listId: "l1" } as Todo }]);
 * const lists = Stream.make([{ id: "l1", value: { id: "l1", name: "Home" } as List }]);
 *
 * const perList = Live.rows({ todos, lists }, ({ lists, todos }) =>
 *   pipe(
 *     todos,
 *     Dataflow.join(lists, (todo) => todo.listId, (list) => list.id),
 *     Dataflow.count(([, list]) => list.name)
 *   )
 * );
 * // → [["Home", 1]]
 * ```
 */
export const rows = <const S extends Sources, A>(
  sources: S,
  build: (collections: Collections<S>) => Dataflow.Collection<A>,
  options: RowsOptions<A> = {}
): Stream.Stream<ReadonlyArray<A>, ErrorOf<S>, ContextOf<S>> => {
  const order = Option.fromUndefinedOr(options.order);
  return changes(sources, build).pipe(
    Stream.mapAccum(
      (): ReadonlyArray<A> => [],
      (page, batch) => {
        const next = applyBatch(page, batch, order);
        return [next, [next]] as const;
      }
    )
  );
};
