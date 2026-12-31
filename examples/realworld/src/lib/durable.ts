/**
 * Durable demo backend
 *
 * The in-page `MemoryBackend`, made to survive a reload: every push's committed
 * mutations are appended to a log in a `KeyValueStore`, and boot replays the
 * log into a fresh backend, so its rows and mutation-id ledger agree with the
 * durable client store again. The `todo`, `northwind` and `realworld` examples
 * carry the same copy of this file.
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { KeyValueStore } from "effect/persistence";
import { Backend, BackendError, Client, MemoryBackend } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";

/** One logged push: the mutations it committed, with the context they ran in. */
const Entry = Schema.Struct({
  clientGroupId: Schema.String,
  identity: Schema.optional(Schema.String),
  mutations: Schema.Array(Protocol.Mutation),
});
type Entry = typeof Entry.Type;

/** Options for {@link make}. */
export interface DurableBackendOptions {
  readonly handlers: Readonly<Record<string, MemoryBackend.BackendHandler>>;
  /** Writes the first boot's rows through the backend it is given, so they are logged too. */
  readonly seed: (backend: Backend.Backend) => Effect.Effect<void>;
}

/** What {@link make} builds: the backend, and whether it was restored from an earlier session. */
export interface DurableBackend {
  readonly backend: Backend.Backend;
  readonly restored: boolean;
}

/** The context a log entry stores: the group, and the identity when it is a string (the examples' only kind). */
const entryOf = (context: Backend.SyncContext, mutations: ReadonlyArray<Protocol.Mutation>): Entry =>
  typeof context.identity === "string"
    ? { clientGroupId: context.clientGroupId, identity: context.identity, mutations }
    : { clientGroupId: context.clientGroupId, mutations };

const contextOf = (entry: Entry): Backend.SyncContext => ({
  clientGroupId: Client.ClientGroupId.make(entry.clientGroupId),
  ...(entry.identity === undefined ? {} : { identity: entry.identity }),
});

/** The mutations of a push that moved the ledger: applied, or permanently rejected. */
const committedOf = (
  mutations: ReadonlyArray<Protocol.Mutation>,
  before: Readonly<Record<string, number>>,
  after: Readonly<Record<string, number>>
): ReadonlyArray<Protocol.Mutation> =>
  Array.filter(
    mutations,
    (mutation) =>
      mutation.mutationId > (before[mutation.clientId] ?? 0) &&
      mutation.mutationId <= (after[mutation.clientId] ?? 0)
  );

/**
 * Build the backend over the `KeyValueStore` in context, which should be
 * scoped to the example (`KeyValueStore.prefix`). The log lives under
 * `server/`. With no log there the backend is new, so the store is cleared
 * first (a client store left from an earlier backend would push ids the new
 * ledger calls a gap) and `seed` runs.
 */
export const make: (
  options: DurableBackendOptions
) => Effect.Effect<
  DurableBackend,
  BackendError | KeyValueStore.KeyValueStoreError | Schema.SchemaError,
  KeyValueStore.KeyValueStore
> = Effect.fn("example/DurableBackend.make")(function* (options: DurableBackendOptions) {
  const root = yield* KeyValueStore.KeyValueStore;
  const log = KeyValueStore.prefix(root, "server/log/");
  const entries = KeyValueStore.toSchemaStore(log, Entry);
  const length = KeyValueStore.toSchemaStore(root, Schema.Finite);
  const inner = yield* MemoryBackend.make(options.handlers);

  const stored = Option.getOrElse(yield* length.get("server/length"), () => 0);
  for (let index = 0; index < stored; index++) {
    const entry = yield* entries.get(String(index));
    if (Option.isSome(entry)) {
      yield* inner.applyMutations(contextOf(entry.value), entry.value.mutations);
    }
  }
  let next = stored;

  const append = (entry: Entry) =>
    entries.set(String(next), entry).pipe(
      Effect.andThen(length.set("server/length", next + 1)),
      Effect.tap(() => Effect.sync(() => (next += 1))),
      Effect.mapError((cause) => new BackendError({ message: "Could not log the push", cause }))
    );

  // One push at a time, so the ledger read before and after a push brackets
  // that push alone, and the log's order is the order the pushes committed in.
  const permit = yield* Semaphore.make(1);
  const backend: Backend.Backend = {
    ...inner,
    applyMutations: (context, mutations) =>
      permit.withPermit(
        Effect.gen(function* () {
          const before = yield* inner.lastMutationIds(context);
          const exit = yield* Effect.exit(inner.applyMutations(context, mutations));
          const after = yield* inner.lastMutationIds(context);
          // A push that fails can still have committed the mutations ahead of
          // the one that failed, so the log follows the ledger, not the result.
          const committed = committedOf(mutations, before, after);
          if (committed.length > 0) yield* append(entryOf(context, committed));
          return yield* exit;
        })
      ),
  };

  if (stored === 0) {
    yield* root.clear;
    yield* options.seed(backend);
  }

  return { backend, restored: stored > 0 };
});

/** The Web Locks {@link holdTab} uses: `navigator.locks` by default; tests provide their own. */
export const TabLocks = Context.Reference<LockManager | undefined>("example/TabLocks", {
  defaultValue: () => globalThis.navigator?.locks,
});

/**
 * Hold the Web Lock `name` for the scope's life, waiting until it is free.
 * The durable stores are safe for one tab at a time, so a second tab waits
 * here until the first closes. Without Web Locks it holds nothing.
 */
export const holdTab = Effect.fnUntraced(function* (
  name: string
): Effect.fn.Return<void, never, Scope.Scope> {
  const locks = yield* TabLocks;
  if (locks === undefined) return;
  yield* Effect.acquireRelease(
    Effect.callback<() => void>((resume, signal) => {
      locks
        .request(
          name,
          { mode: "exclusive", signal },
          () =>
            new Promise<void>((held) => {
              resume(Effect.succeed(() => held()));
            })
        )
        // Interrupted before the lock was granted: nothing to release.
        .catch(() => undefined);
    }),
    (release) => Effect.sync(release),
    { interruptible: true }
  );
});
