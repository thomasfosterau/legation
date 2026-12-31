/**
 * Mutator
 *
 * A mutator is a named, schema-validated write intent defined once and
 * executed twice: optimistically on the client and authoritatively on the
 * backend (ADR-0008). The two implementations may differ — the backend adds
 * validation, permissions, and side effects; conflict resolution IS replay.
 *
 * A `Mutation.Service` class is the app-facing form, shaped like Effect UI's
 * `Command.Service`: its layer attaches the client body, `make` issues it.
 * The plain definition (name + args schema, `make`) is what the wire and the
 * backend's handlers take; backend handlers run inside the app's own
 * transaction (Backend.ts).
 */

import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { dual, identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Pipeable from "effect/Pipeable";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Types from "effect/Types";
import { DuplicateNameError, type MutatorError, type StoreError } from "./Errors.js";
import {
  type ArgsCodec,
  type ArgsInput,
  type ArgsSchema,
  argsSchemaOf,
  type MakeArgs,
  type NoArgs,
} from "./internal/Args.js";

/** A mutator definition: the shared, serializable contract. */
export interface Mutator<Name extends string, Args, ArgsEncoded = unknown> {
  readonly name: Name;
  readonly args: Schema.Codec<Args, ArgsEncoded>;
}

/** Any {@link Mutator} definition, whatever its name and args. */
export type AnyMutator = Mutator<string, any, any>;

/** Define a mutator contract. */
export const make = <const Name extends string, Args, ArgsEncoded>(
  name: Name,
  args: Schema.Codec<Args, ArgsEncoded>
): Mutator<Name, Args, ArgsEncoded> => ({ name, args });

/**
 * The local write surface handed to client-side mutator handlers. Writes
 * apply to the optimistic overlay only; authoritative versions arrive via
 * patches. Handlers must be re-runnable: they execute once optimistically
 * and again on every rebase. Each optimistic mutate runs its handler twice
 * over the same rows and reports `Problems.HandlerNotReplayable` when the
 * runs differ.
 */
export interface LocalWriter {
  /** Write a row; `id` takes a plain string, since handlers mint ids from their args. */
  readonly put: (
    collection: string,
    id: string,
    value: unknown
  ) => Effect.Effect<void, StoreError | MutatorError>;
  /**
   * Delete a row. `put` and `del` fail with a `MutatorError` caused by a
   * `LocalWriteMismatch` when a handler writes across the local / synced
   * line (ADR-0038 §3).
   */
  readonly del: (collection: string, id: string) => Effect.Effect<void, StoreError | MutatorError>;
  /** Read through confirmed rows + overlay (current local view). */
  readonly get: (collection: string, id: string) => Effect.Effect<unknown | undefined, StoreError>;
}

/** A client-side handler for one mutator. */
export type LocalHandler<Args> = (
  args: Args,
  writer: LocalWriter
) => Effect.Effect<void, MutatorError | StoreError>;

/** A set of mutator definitions plus their client-side handlers. */
export interface MutatorRegistry {
  readonly mutators: ReadonlyMap<string, AnyMutator>;
  readonly handlers: ReadonlyMap<string, LocalHandler<any>>;
  /**
   * The names of the local mutations (ADR-0038 §3), which write local
   * collections only and are never journaled or pushed. Absent means none.
   */
  readonly localMutations?: ReadonlySet<string>;
}

/** One registry entry: a mutator and its client handler, local when `kind` says so. */
export interface RegistryEntry {
  readonly mutator: AnyMutator;
  readonly local: LocalHandler<any>;
  /** `"local"` for a local mutation (ADR-0038 §3); absent for an ordinary one. */
  readonly kind?: "local";
}

/** A local mutation: a registry entry whose handler writes local collections only. */
export interface LocalMutation<
  Name extends string,
  Args,
  ArgsEncoded = unknown,
> extends RegistryEntry {
  readonly mutator: Mutator<Name, Args, ArgsEncoded>;
  readonly kind: "local";
}

/**
 * Declare a local mutation (ADR-0038 §3): its handler writes only local
 * collections. Issuing it runs the handler once against the confirmed rows
 * and commits its writes in one batch. It gets no mutation id, no journal
 * entry and no push, so a rebase never replays it and it needn't be
 * idempotent. Pass it to {@link registry} beside the ordinary mutators.
 */
export const local = <const Name extends string, Args, ArgsEncoded>(
  name: Name,
  args: Schema.Codec<Args, ArgsEncoded>,
  handler: LocalHandler<Args>
): LocalMutation<Name, Args, ArgsEncoded> => ({
  mutator: { name, args },
  local: handler,
  kind: "local",
});

/** Pair mutator definitions with client handlers. Duplicate names throw. */
export const registry = (entries: ReadonlyArray<RegistryEntry>): MutatorRegistry => {
  const mutators = new Map<string, AnyMutator>();
  const handlers = new Map<string, LocalHandler<any>>();
  const localMutations = new Set<string>();
  Array.forEach(entries, ({ mutator, local: handler, kind }) => {
    if (mutators.has(mutator.name)) {
      throw new DuplicateNameError({ kind: "mutator", duplicate: mutator.name });
    }
    mutators.set(mutator.name, mutator);
    handlers.set(mutator.name, handler);
    if (kind === "local") localMutations.add(mutator.name);
  });
  const built: MutatorRegistry = { mutators, handlers };
  return localMutations.size === 0 ? built : { ...built, localMutations };
};

/** Whether a registry declares `name` as a local mutation (ADR-0038 §3). */
export const isLocalMutation = (mutators: MutatorRegistry, name: string): boolean =>
  mutators.localMutations?.has(name) === true;

// ─── Mutation services ───────────────────────────────────────────────────────

/** The type id of a {@link Service} class. */
export const TypeId = "~@thomasfosterau/legation/Mutation" as const;

/** The type id of an {@link Issued} mutation. */
export const IssuedTypeId = "~@thomasfosterau/legation/Mutation/Issued" as const;

export type { ArgsCodec, ArgsInput, ArgsSchema, MakeArgs, NoArgs } from "./internal/Args.js";

/**
 * The write surface a {@link Service} body reads from context: the same
 * {@link LocalWriter} a handler from {@link registry} is handed, reached with
 * {@link put}, {@link del} and {@link get}.
 */
export const Writer = Context.Service<LocalWriter>("@thomasfosterau/legation/Mutation/Writer");

/** Write a row through the mutation's {@link Writer}. */
export const put = (
  collection: string,
  id: string,
  value: unknown
): Effect.Effect<void, StoreError | MutatorError, LocalWriter> =>
  Effect.flatMap(Writer, (writer) => writer.put(collection, id, value));

/** Delete a row through the mutation's {@link Writer}. */
export const del = (
  collection: string,
  id: string
): Effect.Effect<void, StoreError | MutatorError, LocalWriter> =>
  Effect.flatMap(Writer, (writer) => writer.del(collection, id));

/** Read a row through confirmed rows and the overlay, through the mutation's {@link Writer}. */
export const get = (
  collection: string,
  id: string
): Effect.Effect<unknown | undefined, StoreError, LocalWriter> =>
  Effect.flatMap(Writer, (writer) => writer.get(collection, id));

/**
 * A {@link Service}'s client body: the optimistic write for one call's args,
 * through {@link put}, {@link del} and {@link get}. It must be re-runnable,
 * because rebase replays it over every new server state. What it returns is
 * ignored.
 */
export type Body<Args> = (
  args: Args
) => Effect.Effect<unknown, MutatorError | StoreError, LocalWriter>;

/**
 * An issued mutation, as {@link Service}'s `make` returns it: the invocation
 * the journal stores (`name` and decoded `args`), for `Client.mutate`.
 * `afterRefetch` is the budget {@link afterRefetch} set, if any.
 */
export interface Issued<
  out Self = unknown,
  out Key extends string = string,
  out Args = unknown,
  out E = unknown,
>
  extends Pipeable.Pipeable {
  readonly [IssuedTypeId]: {
    readonly _Self: Types.Covariant<Self>;
    readonly _E: Types.Covariant<E>;
  };
  readonly _tag: "Mutation";
  /** The mutation's name: its {@link Service}'s key, what the journal and the wire name it by. */
  readonly name: Key;
  /** The decoded args the client body runs on; the journal stores them encoded. */
  readonly args: Args;
  /** How long `Client.mutate` waits for the pull that reveals the confirmed rows. */
  readonly afterRefetch: Duration.Duration | undefined;
}

/** Any {@link Issued} mutation. */
export type AnyIssued = Issued<any, string, any, any>;

/** Whether a value is an {@link Issued} mutation. */
export const isIssued = (input: unknown): input is AnyIssued =>
  Predicate.hasProperty(input, IssuedTypeId);

const issuedVariance = { _Self: identity, _E: identity };

const IssuedProto = {
  [IssuedTypeId]: issuedVariance,
  _tag: "Mutation",
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments);
  },
};

const makeIssued = (
  name: string,
  args: unknown,
  budget: Duration.Duration | undefined
): AnyIssued => Object.assign(Object.create(IssuedProto), { name, args, afterRefetch: budget });

/**
 * Hold a mutation's success until the pull that covers it reveals its
 * confirmed rows, waiting at most `budget` (Effect UI's
 * `Command.afterRefetch`). Without it `Client.mutate` succeeds on journal,
 * with the optimistic rows already applied. A permanent rejection, or a
 * budget that runs out, ends the wait at once. Zero does not wait.
 */
export const afterRefetch: {
  (budget: Duration.Input): <I extends AnyIssued>(self: I) => I;
  <I extends AnyIssued>(self: I, budget: Duration.Input): I;
} = dual(2, <I extends AnyIssued>(self: I, budget: Duration.Input): I =>
  Object.assign(Object.create(IssuedProto), {
    name: self.name,
    args: self.args,
    afterRefetch: Duration.fromInputUnsafe(budget),
  })
);

/**
 * A mutation class, as {@link Service} returns it: a `Context.Service` whose
 * value is the client {@link Body}, attached with `toLayer`, with the typed
 * statics Effect UI's `Command.Service` has.
 */
export interface Service<
  in out Self,
  in out Key extends string,
  in out Args extends ArgsCodec,
  in out Error extends Schema.Top,
> extends Context.ServiceClass<Self, Key, Body<Args["Type"]>> {
  readonly [TypeId]: typeof TypeId;
  /** The args Schema: the one given, or the struct a fields record makes. */
  readonly args: Args;
  /**
   * The typed permanent rejection the server's handler can fail with.
   * Defaults to `Schema.Never`.
   */
  readonly error: Error;
  /**
   * The plain definition (name and args), what the wire, the server's
   * handlers and `Server`'s registries take.
   */
  readonly definition: Mutator<Key, Args["Type"], Args["Encoded"]>;
  /**
   * Whether this is a local mutation (ADR-0038 §3): declared with
   * `local: true`, it writes local collections only and is never journaled.
   */
  readonly local: boolean;
  /**
   * A Layer providing this mutation's client body, from a body or an Effect
   * that builds one. The body runs optimistically and again on every rebase,
   * so it must be re-runnable. The server's handler is registered on the
   * backend.
   */
  toLayer<LE = never, LR = never>(
    build: Body<Args["Type"]> | Effect.Effect<Body<Args["Type"]>, LE, LR>
  ): Layer.Layer<Self, LE, Exclude<LR, Scope.Scope>>;
  /** Issue the mutation with its args, for `Client.mutate`. */
  make(...args: MakeArgs<Args["Type"]>): Issued<Self, Key, Args["Type"], Error["Type"]>;
}

/** Any {@link Service} class. */
export type AnyService = Service<any, any, any, any>;

/** Whether a value is a {@link Service} class. */
export const isService = (input: unknown): input is AnyService =>
  Predicate.hasProperty(input, TypeId);

/** The service identifier a {@link Service} class is provided under. */
export type Identifier<S> = S extends Context.Service<infer Self, any> ? Self : never;

/** The decoded args of a {@link Service} class or an {@link Issued} mutation. */
export type ArgsOf<S> =
  S extends Service<any, any, infer Args, any>
    ? Args["Type"]
    : S extends Issued<any, any, infer Args, any>
      ? Args
      : never;

/** The typed rejection of a {@link Service} class or an {@link Issued} mutation. */
export type ErrorOf<S> =
  S extends Service<any, any, any, infer Error>
    ? Error["Type"]
    : S extends Issued<any, any, any, infer E>
      ? E
      : never;

/**
 * Define a mutation class, shaped like Effect UI's `Command.Service`. Attach
 * its client body with `toLayer`, and issue it with `make`:
 *
 * ```ts
 * class SetTodo extends Mutation.Service<SetTodo>()("todo/set", {
 *   args: { id: Schema.String, title: Schema.String },
 * }) {
 *   static readonly layer = this.toLayer(({ id, title }) => Mutation.put("todos", id, { id, title }));
 * }
 *
 * yield* client.mutate(SetTodo.make({ id: "1", title: "ship it" }));
 * ```
 *
 * - `args` is a fields record or any Schema, an empty struct when omitted.
 *   The journal stores them encoded.
 * - `error` is the typed permanent rejection the server can return,
 *   `Schema.Never` when omitted.
 *
 * Effect UI's `optimistic`, `writes` and `invalidates` have no counterpart:
 * the replayed body is the optimistic write, and the pull that follows it
 * is the invalidation. Nor do `mode` and `group`: the journal applies every
 * mutation in order, exactly once. Effect UI's `success` has none either: a
 * body writes rows, and its result is ignored.
 *
 * A Client takes the classes in `mutations` and reads each body from its
 * context, so provide each class's layer where the Client is made
 * ({@link registryFrom}).
 */
export const Service: <Self>() => <
  const Key extends string,
  const In extends ArgsInput = NoArgs,
  Error extends Schema.Top = Schema.Never,
>(
  key: Key,
  options?: {
    readonly args?: In | undefined;
    readonly error?: Error | undefined;
    /** Declare a local mutation (ADR-0038 §3): see {@link local}. */
    readonly local?: boolean;
  }
) => Service<Self, Key, ArgsSchema<In>, Error> =
  () =>
  (
    key: string,
    options?: {
      readonly args?: ArgsInput | undefined;
      readonly error?: Schema.Top | undefined;
      readonly local?: boolean;
    }
  ): any => {
    // Built at runtime from the options its declared type reads, as Effect
    // UI's is, so the implementation is `any` beneath that declaration.
    const args = argsSchemaOf(options?.args);
    const error = options?.error ?? Schema.Never;
    const definition: AnyMutator = { name: key, args };
    const Base = Context.Service<unknown, Body<unknown>>()(key);
    return class MutationService extends Base {
      static readonly [TypeId] = TypeId;
      static readonly args = args;
      static readonly error = error;
      static readonly definition = definition;
      static readonly local = options?.local === true;
      static toLayer(
        build: Body<unknown> | Effect.Effect<Body<unknown>, unknown, unknown>
      ): Layer.Layer<unknown, unknown, unknown> {
        return Effect.isEffect(build) ? Layer.effect(Base, build) : Layer.succeed(Base, build);
      }
      static make(value: unknown = {}): AnyIssued {
        return makeIssued(key, value, undefined);
      }
    };
  };

/** Adapt a {@link Service} body to the handler a {@link MutatorRegistry} holds. */
const handlerOf =
  (body: Body<any>): LocalHandler<any> =>
  (args, writer) =>
    Effect.asVoid(Effect.provideService(body(args), Writer, writer));

/**
 * The registry a set of {@link Service} classes make, each body read from
 * context, merged after the entries of any `base` registries (a
 * `CrudMutation.registry`, say). Duplicate names throw, as {@link registry}'s do.
 */
export const registryFrom: <const Services extends ReadonlyArray<AnyService>>(
  services: Services,
  ...base: ReadonlyArray<MutatorRegistry>
) => Effect.Effect<MutatorRegistry, never, Identifier<Services[number]>> = (
  services: ReadonlyArray<AnyService>,
  ...base: ReadonlyArray<MutatorRegistry>
): Effect.Effect<MutatorRegistry, never, any> =>
  Effect.map(
    Effect.forEach(
      services,
      (service) =>
        Effect.map(service, (body): RegistryEntry =>
          service.local
            ? { mutator: service.definition, local: handlerOf(body), kind: "local" }
            : { mutator: service.definition, local: handlerOf(body) }
        ),
      { concurrency: 1 }
    ),
    (entries) =>
      registry([
        ...Array.flatMap(base, (existing) =>
          Array.flatMap(Array.fromIterable(existing.handlers), ([name, handler]) => {
            const mutator = existing.mutators.get(name);
            if (mutator === undefined) return [];
            return [
              isLocalMutation(existing, name)
                ? { mutator, local: handler, kind: "local" as const }
                : { mutator, local: handler },
            ];
          })
        ),
        ...entries,
      ])
  );
