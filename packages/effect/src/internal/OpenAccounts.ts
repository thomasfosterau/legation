/**
 * OpenAccounts
 *
 * The accounts that are open and not active, each syncing on an engine of its own, with its own
 * store, connection and client group. An engine runs only while no other has the account's replica:
 * a move to the account waits for it to stop.
 *
 * This module is private.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ActivityLog from "../ActivityLog.js";
import type { AttachedEngine, ClientEngine, Reads, SyncFailure } from "../ClientEngine.js";
import type { ClientStore } from "../ClientStore.js";
import type { StoreError } from "../Errors.js";
import * as Identity from "../Identity.js";
import * as Problems from "../Problems.js";
import type { ClientGroupId } from "../Protocol.js";
import { NamedSubscription } from "../Protocol.js";
import { Subset } from "../Subset.js";
import type { CallError, ClientTransport } from "../Transport.js";
import { all, type Book, type Kept } from "./AccountBook.js";

const ReadsFromJson = Schema.fromJsonString(
  Schema.Struct({ subsets: Schema.Array(Subset), named: Schema.Array(NamedSubscription) })
);

const encodeReads = Schema.encodeEffect(ReadsFromJson);
const decodeReads = Schema.decodeEffect(ReadsFromJson);

/** The text of what an account was last pulled for, as it is stored. */
export const writtenReads = (reads: Reads): Effect.Effect<string, Schema.SchemaError> =>
  encodeReads(reads);

/** What an account was last pulled for, from its stored text. */
export const readReads = (text: string): Effect.Effect<Reads, Schema.SchemaError> =>
  decodeReads(text);

/** Where what an account was last pulled for is kept, given the prefix of its replica. */
export const readsKey = ({ prefix }: Pick<Kept, "prefix">): string => `${prefix}reads`;

interface Options {
  /** The connection of one account, with that account's credentials. */
  readonly connect: (account: {
    readonly identity: Identity.Fingerprint;
    readonly clientGroupId: ClientGroupId;
  }) => Effect.Effect<ClientTransport, never, Scope.Scope>;
  readonly storeOf: (
    prefix: string,
    identity: Identity.Fingerprint
  ) => Effect.Effect<ClientStore, StoreError>;
  /** What the account was last pulled for; `None` where it never was with this turned on. */
  readonly readsOf: (kept: Kept) => Effect.Effect<Option.Option<Reads>, StoreError>;
  /** The list as it is now. */
  readonly book: Effect.Effect<Book>;
}

type Status =
  | { readonly _tag: "Refused" }
  /** `engine` waits until it runs, and is `None` where it stopped before it did. */
  | {
      readonly _tag: "Syncing";
      readonly engine: Deferred.Deferred<Option.Option<ClientEngine>>;
    };

const isRefusal = (error: CallError) =>
  P.isTagged(error, "SyncRejectedError") && error.reason === "Unauthorized";

/** `transport`, telling `refused` when the server does not accept its credentials. */
const watched = (transport: ClientTransport, refused: Effect.Effect<unknown>): ClientTransport => {
  const watch = <A>(call: Effect.Effect<A, CallError>) =>
    Effect.tapError(call, (error) => (isRefusal(error) ? refused : Effect.void));
  return {
    ...transport,
    push: (request) => watch(transport.push(request)),
    pull: (request) => watch(transport.pull(request)),
  };
};

/** Whether an account may sync while another is active: the signed-out replica has no credentials. */
const maySync = (kept: Kept) => !kept.isLocked && kept.identity !== Identity.anonymous;

/** Build the set, running nothing until {@link make}'s `run`. */
export const make = Effect.fnUntraced(function* (options: Options) {
  const running = yield* FiberMap.make<Identity.Fingerprint>();
  const statuses = yield* Ref.make(HashMap.empty<Identity.Fingerprint, Status>());
  const failures = yield* PubSub.sliding<SyncFailure>(16);
  // What `run` was called with: a move starts engines from a caller of its own.
  const host = yield* Ref.make(
    Option.none<{
      readonly open: AttachedEngine["open"];
      readonly context: Context.Context<never>;
    }>()
  );

  const syncing = Effect.fnUntraced(function* (
    { identity, prefix, clientId, clientGroupId }: Kept,
    reads: Reads,
    open: AttachedEngine["open"],
    ready: Deferred.Deferred<Option.Option<ClientEngine>>
  ) {
    const refused = yield* Deferred.make<void>();
    const engine = yield* open({
      clientId,
      clientGroupId,
      reads,
      store: yield* options.storeOf(prefix, identity),
      transport: watched(
        yield* options.connect({ identity, clientGroupId }),
        Deferred.succeed(refused, undefined)
      ),
    });
    yield* Effect.forkScoped(
      Stream.runForEach(engine.syncFailures, (failure) => PubSub.publish(failures, failure)),
      { startImmediately: true }
    );
    yield* engine.runSync;
    yield* Deferred.succeed(ready, Option.some(engine));
    yield* Deferred.await(refused);
  }, Effect.scoped);

  const start = Effect.fnUntraced(function* (kept: Kept) {
    const { identity } = kept;
    const hosted = yield* Ref.get(host);
    if (Option.isNone(hosted)) return;
    const { open, context } = hosted.value;
    const engine = yield* Deferred.make<Option.Option<ClientEngine>>();
    const isClaimed = yield* Ref.modify(statuses, (held) =>
      HashMap.has(held, identity)
        ? [false, held]
        : [
            true,
            HashMap.set<Identity.Fingerprint, Status>(held, identity, { _tag: "Syncing", engine }),
          ]
    );
    if (!isClaimed) return;
    yield* Effect.gen(function* () {
      const reads = yield* options.readsOf(kept);
      if (Option.isNone(reads)) {
        yield* Ref.update(statuses, HashMap.remove(identity));
        return;
      }
      yield* syncing(kept, reads.value, open, engine);
      yield* Ref.update(
        statuses,
        HashMap.set<Identity.Fingerprint, Status>(identity, { _tag: "Refused" })
      );
      yield* Problems.report(new Problems.AccountRefused({ identity }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.andThen(
          Ref.update(statuses, HashMap.remove(identity)),
          Effect.logError("Accounts: an open account stopped syncing", cause)
        )
      ),
      Effect.ensuring(Deferred.succeed(engine, Option.none())),
      // One conversation in the activity log, the active account's.
      Effect.provideService(ActivityLog.ActivityLog, ActivityLog.noop),
      Effect.provideContext(context),
      FiberMap.run(running, identity)
    );
  });

  const stop = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
    const fiber = yield* FiberMap.get(running, identity);
    // Waits until its engine is closed, so that the replica has no other writer.
    if (Option.isSome(fiber)) yield* Fiber.interrupt(fiber.value);
    yield* Ref.update(statuses, HashMap.remove(identity));
  });

  /** Sync the open accounts of the list as it is now, and those alone. */
  const follow = Effect.gen(function* () {
    const { others } = yield* options.book;
    yield* Effect.forEach(Arr.filter(others, maySync), start, { concurrency: 1, discard: true });
  });

  const run = (open: AttachedEngine["open"]) =>
    Effect.acquireRelease(
      Effect.flatMap(Effect.context(), (context) =>
        Effect.andThen(Ref.set(host, Option.some({ open, context })), follow)
      ),
      () =>
        Ref.set(host, Option.none()).pipe(
          Effect.andThen(Effect.map(options.book, all)),
          Effect.flatMap(
            Effect.forEach(({ identity }) => stop(identity), {
              concurrency: "unbounded",
              discard: true,
            })
          )
        )
    );

  const statusOf = (identity: Identity.Fingerprint) =>
    Effect.map(Ref.get(statuses), HashMap.get(identity));

  return {
    run,
    follow,
    stop,
    /** Whether an open account syncs, or was refused; `None` where it does neither. */
    status: statusOf,
    /** Sync an account again, whose credentials were refused. */
    resume: (identity: Identity.Fingerprint) =>
      Effect.flatMap(
        statusOf(identity),
        Option.match({
          onNone: () => follow,
          onSome: ({ _tag }) =>
            _tag === "Refused" ? Effect.andThen(stop(identity), follow) : Effect.void,
        })
      ),
    /** The engines that run, waiting for those that are starting. */
    engines: Effect.flatMap(Ref.get(statuses), (held) =>
      Effect.map(
        Effect.forEach(
          HashMap.toValues(held),
          (status) =>
            P.isTagged(status, "Syncing") ? Deferred.await(status.engine) : Effect.succeedNone,
          { concurrency: 1 }
        ),
        Arr.getSomes
      )
    ),
    failures: Stream.fromPubSub(failures),
  };
});
