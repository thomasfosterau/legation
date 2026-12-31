/**
 * TabSession
 *
 * A tab of a device that holds several accounts, which moves from one account
 * to another without a new Client. A **session** is its time on one account: a
 * mirror on that account's channel, and what the topology runs beside it.
 *
 * This module is private.
 */
import {
  Accounts,
  type Identity,
  type Mutation,
  Problems,
  TransportError,
} from "@thomasfosterau/legation";
import { type ClientView, Mirror, MirrorProtocol } from "@thomasfosterau/legation/internal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as BroadcastMirrorChannel from "../BroadcastMirrorChannel.js";
import { type TabAccounts, TabAccountsError } from "../TabAccounts.js";
import * as SwitchingView from "./SwitchingView.js";
import * as Tenancy from "./Tenancy.js";

/** A tab's time on one account. */
export interface Session {
  readonly identity: Identity.Fingerprint;
  /** The account's own channel. */
  readonly channelName: string;
  /** The mirror on it opened last. */
  readonly mirror: Effect.Effect<Mirror.Mirror>;
  /** Close the mirror, once the view reads something else. */
  readonly closeMirror: Effect.Effect<void>;
  /** Open another in its place. */
  readonly openMirror: Effect.Effect<Mirror.Mirror>;
  /** Whether the account is still whoever is signed in. */
  readonly current: Effect.Effect<boolean>;
  /** Waits until another tab opens and shows that it no longer is. */
  readonly ended: Effect.Effect<void>;
  /** What the app said becomes of the account this one takes over from, until it has. */
  readonly last: Effect.Effect<{ readonly last?: Accounts.Last }>;
  /** Waits for a host to start serving the account. */
  readonly hosted: Effect.Effect<void>;
  /** The account is served, here or elsewhere. */
  readonly served: Effect.Effect<void>;
  /** The active account's fate has to be decided first. */
  readonly undecided: (last: Identity.Fingerprint) => Effect.Effect<void>;
  /** The active account could not be locked, so its fate is to be decided again. */
  readonly notLocked: (last: Identity.Fingerprint, error: TabAccountsError) => Effect.Effect<void>;
  readonly failed: (error: TabAccountsError) => Effect.Effect<void>;
  /** Someone else is signed in: report it. The tab stays on the account, unserved. */
  readonly over: Effect.Effect<void>;
}

/** Options for {@link make}. */
export interface Options {
  readonly channelName: string;
  readonly identity: Effect.Effect<Identity.Fingerprint>;
  readonly mutations: Mutation.MutatorRegistry;
  /** The app's choice for the first session, if it made one. */
  readonly last: Option.Option<Accounts.Last>;
  /** Reports that someone else signed in. */
  readonly changed: Effect.Effect<void>;
  /** What the topology runs for a session, in its scope, once the view reads the session's mirror. */
  readonly begin: (
    session: Session,
    view: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
  ) => Effect.Effect<void, never, Scope.Scope>;
}

/** The tab's one view, and its moves between accounts. */
export interface TabSession extends Pick<TabAccounts, "switchTo" | "undecided"> {
  readonly view: ClientView.ClientView;
  /** The account the tab is on. */
  readonly identity: Effect.Effect<Identity.Fingerprint>;
  /** The current session's mirror, once its account is served or a while has passed. */
  readonly mirror: Effect.Effect<Mirror.Mirror>;
}

/** Whether the account is served, as far as this tab knows: not known yet, yes, or refused. */
type Service = "waiting" | "served" | "refused";

interface Running extends Session {
  readonly scope: Scope.Closeable;
  readonly announce: Effect.Effect<void>;
  readonly service: SubscriptionRef.SubscriptionRef<Service>;
  /** Succeeds once the account is served, or fails with why it was not. */
  readonly settled: Effect.Effect<void, TabAccountsError>;
}

const notServed = new TransportError({
  message:
    "TabAccounts: this tab's account is not the one the device serves, so nothing was written; move the tab with `switchTo`",
});

const replaced = new TabAccountsError({
  reason: "IdentityChanged",
  message: "TabAccounts: the signed-in user changed before the account was served",
});

/** Start the tab for whoever is signed in. */
export const make = Effect.fnUntraced(function* (
  options: Options
): Effect.fn.Return<TabSession, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  const turn = yield* Semaphore.make(1);
  const undecided = yield* SubscriptionRef.make(Option.none<Identity.Fingerprint>());

  const build = Effect.fnUntraced(function* (last: Option.Option<Accounts.Last>) {
    const own = yield* Scope.fork(scope);
    return yield* Effect.gen(function* () {
      const tenancy = yield* Tenancy.make(options.channelName, options.identity);
      const settled = yield* Deferred.make<void, TabAccountsError>();
      const service = yield* SubscriptionRef.make<Service>("waiting");
      yield* Effect.addFinalizer(() =>
        Effect.andThen(Deferred.fail(settled, replaced), SubscriptionRef.set(service, "refused"))
      );
      const choice = yield* Ref.make(last);
      const mirrorScope = yield* Scope.fork(own);
      const connect = Effect.flatMap(BroadcastMirrorChannel.make(tenancy.channelName), (channel) =>
        Mirror.make({ channel, mutators: options.mutations })
      );
      const mirror = yield* Ref.make(yield* Scope.provide(connect, mirrorScope));
      const served = Effect.gen(function* () {
        // It was for the move just made, not for one this tab may take part in later.
        yield* Ref.set(choice, Option.none());
        yield* SubscriptionRef.set(undecided, Option.none());
        yield* SubscriptionRef.set(service, "served");
        yield* Deferred.succeed(settled, undefined);
      });
      const standsInTheWay = (active: Identity.Fingerprint) =>
        Effect.andThen(
          SubscriptionRef.set(undecided, Option.some(active)),
          SubscriptionRef.set(service, "refused")
        );
      const failed = (error: TabAccountsError) => Effect.asVoid(Deferred.fail(settled, error));
      // One start stands for any number: whoever waits only looks again.
      const starts = yield* Queue.sliding<void>(1);
      const inbox = yield* (yield* BroadcastMirrorChannel.make(tenancy.channelName)).subscribe;
      yield* Effect.forkScoped(
        Stream.runForEach(inbox, (raw) =>
          Effect.flatMap(MirrorProtocol.decodeHostMessage(raw), (message) =>
            Predicate.isTagged(message, "HostReady")
              ? Effect.andThen(served, Queue.offer(starts, undefined))
              : Effect.void
          )
        )
      );

      return {
        scope: own,
        identity: tenancy.identity,
        channelName: tenancy.channelName,
        announce: tenancy.announce,
        current: tenancy.current,
        ended: tenancy.ended,
        mirror: Ref.get(mirror),
        closeMirror: Scope.close(mirrorScope, Exit.void),
        openMirror: connect.pipe(
          Scope.provide(own),
          Effect.tap((opened) => Ref.set(mirror, opened))
        ),
        last: Effect.map(
          Ref.get(choice),
          Option.match({ onNone: () => ({}), onSome: (value) => ({ last: value }) })
        ),
        hosted: Queue.take(starts),
        served,
        service,
        settled: Deferred.await(settled),
        undecided: Effect.fnUntraced(function* (active) {
          yield* standsInTheWay(active);
          yield* Problems.report(
            new Accounts.AccountUndecided({ last: active, message: UNDECIDED })
          );
        }),
        notLocked: (active, error) => Effect.andThen(standsInTheWay(active), failed(error)),
        failed,
        over: Effect.gen(function* () {
          yield* SubscriptionRef.set(service, "refused");
          yield* SubscriptionRef.set(undecided, Option.none());
          yield* Deferred.fail(settled, replaced);
          yield* options.changed;
        }),
      } satisfies Running;
    }).pipe(Scope.provide(own));
  });

  const first = yield* build(options.last);
  const running = yield* Ref.make<Running>(first);
  const viewRef = yield* SubscriptionRef.make<ClientView.ClientView>(yield* first.mirror);
  const switching = yield* SwitchingView.make(viewRef);

  // A write belongs to the account the tab was on when it was made. It waits to hear whether that
  // is served, as a mirror with no host would lose it, and never goes to one the tab moves to.
  const writing = <A>(
    use: (view: ClientView.ClientView) => Effect.Effect<A, ClientView.ClientViewError>
  ) =>
    Effect.gen(function* () {
      const { service } = yield* Ref.get(running);
      const known = yield* SubscriptionRef.changes(service).pipe(
        Stream.filter((state) => state !== "waiting"),
        Stream.runHead
      );
      // The view first: a move replaces the session before it.
      const current = yield* SubscriptionRef.get(viewRef);
      const isSame = (yield* Ref.get(running)).service === service;

      return isSame && Option.contains(known, "served") ? yield* use(current) : yield* notServed;
    });
  const view: ClientView.ClientView = {
    ...switching,
    mutate: (mutator, args) => writing((now) => now.mutate(mutator, args)),
    mutateWithAck: (mutator, args) => writing((now) => now.mutateWithAck(mutator, args)),
  };
  const mirror = Effect.gen(function* () {
    const { service, mirror: asked } = yield* Ref.get(running);
    yield* SubscriptionRef.changes(service).pipe(
      Stream.filter((state) => state === "served"),
      Stream.runHead,
      Effect.timeoutOption("10 seconds")
    );
    return yield* asked;
  });
  const start = (session: Running) =>
    Effect.andThen(session.announce, options.begin(session, viewRef)).pipe(
      Scope.provide(session.scope)
    );
  yield* start(first);

  // The view leaves the last session before that closes, so no call reaches a closed engine, and
  // the last session is closed before the tabs are told, so it does not take the news as its own.
  const enter = Effect.fnUntraced(function* (last: Accounts.Last) {
    const next = yield* build(Option.some(last));
    const previous = yield* Ref.getAndSet(running, next);
    yield* SubscriptionRef.set(viewRef, yield* next.mirror);
    yield* Scope.close(previous.scope, Exit.void);
    yield* SubscriptionRef.set(undecided, Option.none());
    yield* start(next);

    return next;
  }, Effect.uninterruptible);

  const switchTo: TabAccounts["switchTo"] = Effect.fn("legation-browser/TabAccounts.switchTo")(
    function* ({ last }) {
      const session = yield* Semaphore.withPermit(
        turn,
        Effect.gen(function* () {
          const now = yield* Ref.get(running);
          const isThere =
            (yield* SubscriptionRef.get(now.service)) === "served" && (yield* now.current);

          return isThere ? Option.none<Running>() : Option.some(yield* enter(last));
        })
      );
      if (Option.isSome(session)) yield* session.value.settled;
    }
  );

  return {
    view,
    identity: Effect.map(Ref.get(running), (session) => session.identity),
    mirror,
    switchTo,
    undecided: SubscriptionRef.changes(undecided),
  };
});

const UNDECIDED =
  "TabAccounts: another account is active and never signed out, so this tab is served nothing; say whether to lock or keep it (`switchTo({ last })`)";
