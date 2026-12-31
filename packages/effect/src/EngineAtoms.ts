/**
 * EngineAtoms
 *
 * The engine's `effect/reactivity` Atom surface (ADR-0007), for apps that
 * use Effect's own Atom bindings: live query, named-query and aggregate
 * atoms that re-emit from the engine's streams, and mutation atoms. An
 * alternative to the framework hooks (`@thomasfosterau/legation-svelte`),
 * which run the Client's streams directly. `LiveQuery` binds a resolved
 * observe source (a `ClientEngine` or a `Mirror`) instead of the layer.
 */

import type * as Cause from "effect/Cause";
import type * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Array from "effect/Array";
import * as HashMap from "effect/HashMap";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";
import type { AsyncResult, AtomRegistry, Reactivity } from "effect/reactivity";
import {
  ClientEngine,
  type LocalRow,
  type MutationOutcome,
  type TypedRow,
} from "./ClientEngine.js";
import * as Aggregate from "./Aggregate.js";
import * as Client from "./Client.js";
import * as ClientView from "./ClientView.js";
import type { MutatorError, QueryError, StoreError } from "./Errors.js";
import * as Hash from "./Hash.js";
import * as AtomFamily from "./internal/AtomFamily.js";
import * as MutationState from "./MutationState.js";
import * as Mutator from "./Mutator.js";
import * as Node from "./Node.js";
import type * as Query from "./Query.js";
import * as Subset from "./Subset.js";

type Rows = ReadonlyArray<LocalRow>;

/**
 * A live query's Atom value: the current rows as an `AsyncResult`. A
 * never-ending source stays `Success` after the first emission;
 * `NoSuchElementError` only appears if a source completes without emitting.
 */
export type LiveQueryResult = AsyncResult.AsyncResult<
  Rows,
  StoreError | MutatorError | Cause.NoSuchElementError
>;

/**
 * A typed live query's Atom value: the current rows refined to the row type
 * `A`, as an `AsyncResult`. `TypedLiveQueryResult<unknown>` is structurally
 * {@link LiveQueryResult}, so plain-subset callers are unaffected.
 */
export type TypedLiveQueryResult<A> = AsyncResult.AsyncResult<
  ReadonlyArray<TypedRow<A>>,
  StoreError | MutatorError | Cause.NoSuchElementError
>;

/** A named query's Atom value (adds `QueryError` to the failure channel). */
export type NamedQueryResult = AsyncResult.AsyncResult<
  Rows,
  StoreError | MutatorError | QueryError | Cause.NoSuchElementError
>;

/** A live aggregate's Atom value: the current aggregate value as an `AsyncResult`. */
export type AggregateResult = AsyncResult.AsyncResult<
  Aggregate.AggregateValue,
  StoreError | MutatorError | Cause.NoSuchElementError
>;

/** A live grouped-aggregate's Atom value: the per-group record as an `AsyncResult`. */
export type GroupedAggregateResult = AsyncResult.AsyncResult<
  Record<string, Aggregate.AggregateValue>,
  StoreError | MutatorError | Cause.NoSuchElementError
>;

/**
 * What to write to the mutation atom to run a mutator optimistically: an
 * issued mutation (`Mutation.Service`'s `make`), or a name and its args.
 */
export type MutationArg =
  | Mutator.AnyIssued
  | {
      readonly mutator: string;
      readonly args: unknown;
    };

/** A read class's Atom value: its rows as an `AsyncResult`. */
export type ServiceQueryResult<A> = AsyncResult.AsyncResult<
  A,
  ClientView.ClientViewError | Cause.NoSuchElementError
>;

/** The name and args a {@link MutationArg} journals. */
const nameAndArgs = (arg: MutationArg): readonly [string, unknown] =>
  Mutator.isIssued(arg) ? [arg.name, arg.args] : [arg.mutator, arg.args];

/** The mutation-state map's Atom value: an `AsyncResult` of the current map. */
export type MutationStatesResult = AsyncResult.AsyncResult<
  MutationState.MutationStateMap,
  Cause.NoSuchElementError
>;

/** A `mutationsFor` selector's Atom value: the matching states, oldest first. */
export type MutationsForResult = AsyncResult.AsyncResult<
  ReadonlyArray<MutationState.MutationState>,
  Cause.NoSuchElementError
>;

/** The engine's reactive surface, built from its layer. */
export interface EngineAtoms {
  /**
   * The runtime backing every engine atom. It is kept alive, so the engine is
   * built once per registry, survives every atom unmounting, and is released
   * when the registry is disposed.
   */
  readonly runtime: Atom.AtomRuntime<ClientEngine>;
  /**
   * The Atom for a subset's live results. Stable per subset identity
   * (`Subset.hash`): the same subset yields the same Atom, so mounting it
   * from many components shares one subscription, and an Atom nothing holds
   * can be collected. A {@link Subset.TypedSubset}
   * refines the Atom's rows to its row type.
   */
  readonly liveQuery: {
    <A>(subset: Subset.TypedSubset<A>): Atom.Atom<TypedLiveQueryResult<A>>;
    (subset: Subset.Subset): Atom.Atom<LiveQueryResult>;
  };
  /**
   * The Atom for a read class's live rows (`Query.Service`), stable per
   * (class, args). Observing registers the read's windows, as
   * `Client.observe` does, through a Client over the engine and the graph
   * given to {@link fromLayer}.
   */
  readonly query: <S extends Query.AnyService>(
    query: S,
    args: Query.ArgsOf<S>
  ) => Atom.Atom<ServiceQueryResult<Query.SuccessOf<S>>>;
  /**
   * The Atom for a named query's live results, stable per (name, args).
   *
   * @deprecated Define a `Query.Service` and read it with {@link EngineAtoms.query}.
   */
  readonly namedQuery: (name: string, args: unknown) => Atom.Atom<NamedQueryResult>;
  /**
   * The Atom for a subset's live aggregate value. Stable per
   * `(subset hash, aggregate)`, so mounting it from many components shares one
   * subscription. Re-emits only when the aggregate value changes.
   */
  readonly aggregate: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate
  ) => Atom.Atom<AggregateResult>;
  /** The Atom for a subset's live grouped aggregate, stable per `(subset hash, aggregate, groupBy)`. */
  readonly aggregateGrouped: (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ) => Atom.Atom<GroupedAggregateResult>;
  /**
   * Write a {@link MutationArg} to run a mutator; its result is an
   * `AsyncResult`. Shared by every caller and concurrent: a write never
   * interrupts one still running, and the value settles once every
   * overlapping call has.
   */
  readonly mutation: Atom.AtomResultFn<MutationArg, void, MutatorError | StoreError>;
  /**
   * The Atom for the engine's whole keyed mutation-state map —
   * `ClientEngine.mutationStates` re-emits on every fold; a single shared
   * Atom, so mounting it from many components shares one subscription.
   */
  readonly mutationStates: Atom.Atom<MutationStatesResult>;
  /**
   * A derived selector over {@link mutationStates}, filtered to one mutator
   * and sorted oldest-journaled first — "N unsent changes" or "list failed
   * intents" for one mutator in one line. Stable per `mutator`.
   */
  readonly mutationsFor: (mutator: string) => Atom.Atom<MutationsForResult>;
  /**
   * Like {@link mutation}, but its result resolves with the mutation's
   * authoritative outcome (applied or permanently rejected) once the backend
   * settles it; the atom stays `Waiting` until then. Shared and concurrent
   * like {@link mutation}, so overlapping calls all run, but the shared value
   * holds one outcome for all of them: a caller that needs its own uses
   * {@link mutationWithAckFor}.
   */
  readonly mutationWithAck: Atom.AtomResultFn<
    MutationArg,
    MutationOutcome,
    MutatorError | StoreError
  >;
  /**
   * A {@link mutationWithAck} of the caller's own, stable per `key` (for
   * example a component's id) while the caller holds it, so its value is the
   * outcome of that caller's latest call.
   */
  readonly mutationWithAckFor: (
    key: string
  ) => Atom.AtomResultFn<MutationArg, MutationOutcome, MutatorError | StoreError>;
}

/** Run a mutator and wait for its authoritative outcome. */
const mutateWithAck = (arg: MutationArg) =>
  Effect.flatMap(ClientEngine, (engine) =>
    engine.mutateWithAck(...nameAndArgs(arg)).pipe(Effect.flatMap((handle) => handle.acknowledged))
  );

/**
 * Build the engine's reactive surface from its layer. The layer must provide
 * `ClientEngine` with all of its own dependencies already satisfied —
 * `Atom.runtime` supplies only `AtomRegistry`/`Reactivity`. The engine is
 * built on first use and released when the registry is disposed.
 */
export const fromLayer = (
  engineLayer: Layer.Layer<ClientEngine, never, AtomRegistry.AtomRegistry | Reactivity.Reactivity>,
  options?: {
    /** The node graph read classes are planned against; needed for a read with `include`. */
    readonly nodes?: Node.NodeRegistry;
  }
): EngineAtoms => {
  // Kept alive: a plain runtime atom closes the engine's scope when its last
  // atom unmounts, and the next mount builds a fresh engine.
  const runtime = Atom.keepAlive(Atom.runtime(engineLayer));

  const liveQuery = AtomFamily.keyed(
    Subset.hash,
    (subset: Subset.Subset): Atom.Atom<LiveQueryResult> =>
      runtime.atom(Stream.unwrap(Effect.map(ClientEngine, (engine) => engine.observe(subset))))
  );

  const namedQueryFamily = AtomFamily.keyed(
    (query: { readonly name: string; readonly args: unknown }) =>
      `${query.name}:${Hash.canonicalJson(query.args)}`,
    ({ name, args }): Atom.Atom<NamedQueryResult> =>
      runtime.atom(
        Stream.unwrap(Effect.map(ClientEngine, (engine) => engine.observeNamed(name, args)))
      )
  );
  const namedQuery = (name: string, args: unknown): Atom.Atom<NamedQueryResult> =>
    namedQueryFamily({ name, args });

  // One Client per engine, so every read class shares its window ledger.
  const nodes = options?.nodes ?? Node.registry([]);
  const clients = new WeakMap<ClientEngine, Client.Client>();
  const clientOf = (engine: ClientEngine): Client.Client => {
    const existing = clients.get(engine);
    if (existing !== undefined) return existing;
    const client = Client.fromView(nodes, ClientView.fromEngine(engine));
    clients.set(engine, client);
    return client;
  };
  const queryFamily = AtomFamily.keyed(
    (entry: { readonly query: Query.AnyService; readonly args: unknown }) =>
      `${entry.query.key}:${Hash.canonicalJson(entry.args)}`,
    ({ query, args }): Atom.Atom<ServiceQueryResult<unknown>> =>
      runtime.atom(
        Stream.unwrap(
          Effect.map(ClientEngine, (engine) =>
            Stream.provideService(query["~rows"](args), Client.Client, clientOf(engine))
          )
        )
      )
  );
  // SAFETY: the Atom holds the rows the class's own statics resolve.
  const serviceQuery = ((service: Query.AnyService, args: unknown) =>
    queryFamily({ query: service, args })) as EngineAtoms["query"];

  const aggregateFamily = AtomFamily.keyed(
    (query: { readonly subset: Subset.Subset; readonly agg: Aggregate.Aggregate }) =>
      `${Subset.hash(query.subset)}:${Hash.canonicalJson(query.agg)}`,
    ({ subset, agg }): Atom.Atom<AggregateResult> =>
      runtime.atom(
        Stream.unwrap(Effect.map(ClientEngine, (engine) => engine.observeAggregate(subset, agg)))
      )
  );
  const aggregate = (subset: Subset.Subset, agg: Aggregate.Aggregate): Atom.Atom<AggregateResult> =>
    aggregateFamily({ subset, agg });

  const groupedFamily = AtomFamily.keyed(
    (query: {
      readonly subset: Subset.Subset;
      readonly agg: Aggregate.Aggregate;
      readonly groupBy: string;
    }) => `${Subset.hash(query.subset)}:${Hash.canonicalJson(query.agg)}:${query.groupBy}`,
    ({ subset, agg, groupBy }): Atom.Atom<GroupedAggregateResult> =>
      runtime.atom(
        Stream.unwrap(
          Effect.map(ClientEngine, (engine) => engine.observeAggregateGrouped(subset, agg, groupBy))
        )
      )
  );
  const aggregateGrouped = (
    subset: Subset.Subset,
    agg: Aggregate.Aggregate,
    groupBy: string
  ): Atom.Atom<GroupedAggregateResult> => groupedFamily({ subset, agg, groupBy });

  // Concurrent: without it a write recomputes the shared atom and interrupts
  // the call still running, so one caller's mutation cancels another's.
  const mutation = runtime.fn(
    (arg: MutationArg) =>
      Effect.flatMap(ClientEngine, (engine) => engine.mutate(...nameAndArgs(arg))),
    { concurrent: true }
  );

  const mutationWithAck = runtime.fn(mutateWithAck, { concurrent: true });
  const mutationWithAckFor = Atom.family((_key: string) =>
    runtime.fn(mutateWithAck, { concurrent: true })
  );

  // A single shared atom for the whole map; `mutationsFor` derives from it
  // (Atom.mapResult) rather than opening a second engine subscription.
  const mutationStates: Atom.Atom<MutationStatesResult> = runtime.atom(
    Stream.unwrap(Effect.map(ClientEngine, (engine) => engine.mutationStates))
  );

  const mutationsFor = Atom.family((mutator: string): Atom.Atom<MutationsForResult> =>
    Atom.mapResult(mutationStates, (states) =>
      Array.sortWith(
        Array.filter(HashMap.values(states), (state) => state.mutator === mutator),
        (state) => state.mutationId,
        Order.Number
      )
    )
  );

  return {
    runtime,
    liveQuery,
    query: serviceQuery,
    namedQuery,
    aggregate,
    aggregateGrouped,
    mutation,
    mutationWithAck,
    mutationWithAckFor,
    mutationStates,
    mutationsFor,
  };
};
