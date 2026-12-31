/**
 * NamedQueries
 *
 * The named-subscription registry of the client engine: which named queries
 * are subscribed, with their args encoded and keyed, and how a name resolves
 * to its client-side definition and local subset. The registry is the only
 * state; every change goes through `subscribe`, `unsubscribe` or `clear`.
 *
 * This module is private.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { QueryError } from "../../Errors.js";
import * as Hash from "../../Hash.js";
import type * as Query from "../../Query.js";
import type * as Subset from "../../Subset.js";

/** A named subscription as the engine holds it: its args already encoded. */
export interface NamedEntry {
  readonly name: string;
  readonly argsEncoded: unknown;
}

interface KeyedEntry extends NamedEntry {
  readonly key: string;
}

/** The named-subscription registry and the name-to-subset resolution over it. */
export interface NamedQueries {
  /** The subscribed entries, in subscription order. */
  readonly entries: Effect.Effect<ReadonlyArray<NamedEntry>>;
  /** Each subscribed entry's local subset; `None` where its query or args no longer resolve. */
  readonly subsets: Effect.Effect<ReadonlyArray<Option.Option<Subset.Subset>>>;
  /** Adds a subscription; subscribing the same name and args twice keeps one. */
  readonly subscribe: (name: string, args: unknown) => Effect.Effect<void, QueryError>;
  readonly unsubscribe: (name: string, args: unknown) => Effect.Effect<void, QueryError>;
  /** Drops every subscription, as a reset does. */
  readonly clear: Effect.Effect<void>;
  /** The local subset a named query reads for these (decoded) args. */
  readonly localSubset: (name: string, args: unknown) => Effect.Effect<Subset.Subset, QueryError>;
  /** An entry's local subset; `None` where its query or args no longer resolve. */
  readonly resolve: (entry: NamedEntry) => Effect.Effect<Option.Option<Subset.Subset>>;
}

/** Builds an empty registry over the engine's query definitions. */
export const make = Effect.fnUntraced(function* (
  queries: Query.QueryRegistry
): Effect.fn.Return<NamedQueries> {
  const registry = yield* Ref.make<ReadonlyArray<KeyedEntry>>([]);

  const definitionOf = (
    name: string
  ): Effect.Effect<
    { readonly definition: Query.AnyQuery; readonly local: Query.LocalQuery<any> },
    QueryError
  > => {
    const definition = queries.queries.get(name);
    const local = queries.locals.get(name);
    return definition === undefined || local === undefined
      ? Effect.fail(new QueryError({ message: `Unknown query: ${name}`, query: name }))
      : Effect.succeed({ definition, local });
  };

  const keyed = (name: string, args: unknown): Effect.Effect<KeyedEntry, QueryError> =>
    definitionOf(name).pipe(
      Effect.flatMap(({ definition }) =>
        Schema.encodeUnknownEffect(definition.args)(args).pipe(
          Effect.mapError(
            (cause) =>
              new QueryError({ message: `Invalid args for query "${name}"`, query: name, cause })
          )
        )
      ),
      Effect.map((argsEncoded) => ({
        name,
        argsEncoded,
        key: `${name}:${Hash.canonicalJson(argsEncoded)}`,
      }))
    );

  const resolve = (entry: NamedEntry): Effect.Effect<Option.Option<Subset.Subset>> =>
    definitionOf(entry.name).pipe(
      Effect.flatMap(({ definition, local }) =>
        Schema.decodeUnknownEffect(definition.args)(entry.argsEncoded).pipe(
          Effect.map((decoded) => Option.some(local(decoded)))
        )
      ),
      Effect.catchTag(["QueryError", "SchemaError"], () => Effect.succeedNone)
    );

  const entries: Effect.Effect<ReadonlyArray<NamedEntry>> = Ref.get(registry);

  return {
    entries,
    subsets: entries.pipe(
      Effect.flatMap((all) => Effect.forEach(all, resolve, { concurrency: 1 }))
    ),
    subscribe: (name, args) =>
      keyed(name, args).pipe(
        Effect.flatMap((entry) =>
          Ref.update(registry, (current) =>
            Array.some(current, (keyedEntry) => keyedEntry.key === entry.key)
              ? current
              : [...current, entry]
          )
        )
      ),
    unsubscribe: (name, args) =>
      keyed(name, args).pipe(
        Effect.flatMap((entry) =>
          Ref.update(registry, (current) =>
            Array.filter(current, (keyedEntry) => keyedEntry.key !== entry.key)
          )
        )
      ),
    clear: Ref.set(registry, []),
    localSubset: (name, args) => definitionOf(name).pipe(Effect.map(({ local }) => local(args))),
    resolve,
  };
});
