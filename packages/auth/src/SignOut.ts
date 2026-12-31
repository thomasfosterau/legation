/**
 * SignOut
 *
 * The client half: keep the durable replica scoped to the signed-in user
 * across a session change. When the signed-in user
 * changes — sign-out, an account switch, a sign-in —
 * {@link onSessionChange} adopts the new principal's fingerprint with
 * `Client.reset`, whose transition rule decides what survives:
 *
 * - the same user: `Unchanged`, nothing moves;
 * - signed out → signed in: `Upgrade`, the warm replica and its journal stay
 *   (the rows a public session synced are a subset of what the user may read);
 * - anything else, sign-out and account switch included: `Reset` — confirmed
 *   rows, the pull cookie and every subscription are dropped.
 *
 * **The pending journal is quarantined, not flushed and not discarded.** On a
 * reset, unpushed writes move to a quarantine keyed by the superseded user's
 * fingerprint: never pushed under the next session (that would be a forged
 * write), never thrown away (that is the user's data), and pushable again if
 * that user signs back in on this device. A flush first would push them
 * under whatever credentials the transport carries by the time the change is
 * observed, which after a sign-out or an account switch are no longer the
 * author's. An app that wants them sent pushes before it signs out.
 *
 * **A session that ends by itself is not a sign-out** (ADR-0050). It expired or
 * was revoked, and nobody asked to leave the device: {@link follow} keeps the
 * replica, sends nothing and says so ({@link Following.sessionEnded}). The app
 * says when a person signs out ({@link Following.signOut}).
 *
 * {@link follow} subscribes the listener to effect-auth's session Atoms
 * ({@link sessionStoreOf}), so an app wires nothing by hand; {@link fingerprintOfSession} is the
 * stamp to boot a Client with (`Client.make({ identity })`).
 *
 * This module imports nothing of effect-auth (its root barrel reaches
 * `node:crypto`; its client store is read by shape), so it is safe in a
 * browser or a service worker; it lives on the package's `./client` entry.
 */

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Digest from "effect/crypto/Digest";
import type { SessionState } from "@thomasfosterau/effect-auth/client/atoms";
import { type Accounts, type Client, Identity, TransportError } from "@thomasfosterau/legation";
import type { ClientEngine, ClientView } from "@thomasfosterau/legation/internal";

/**
 * What a session change is read from: the signed-in user's id. Both
 * effect-auth's server `SessionWithUser` and its client store's
 * `SessionWithUserView` have this shape.
 */
export interface SessionSubject {
  readonly user: { readonly id: string };
}

/** The domain separator hashed in front of a user id, so the fingerprint is this package's alone. */
const fingerprintDomain = "legation-auth/v1:";

/**
 * The identity fingerprint of a user: `legation-auth:sha256:` and the hex
 * SHA-256 of the user id under this package's domain separator. It is a hash
 * of the session subject, never the id itself (CONTEXT.md, "Identity
 * fingerprint"), and the same user always gets the same one. It needs effect's
 * `Digest` service: provide `Digest.layerWebCrypto` (from `effect/crypto`),
 * which runs on `crypto.subtle` — a browser exposes it only in a secure
 * context.
 */
export const fingerprintOf: (
  userId: string
) => Effect.Effect<Identity.Fingerprint, never, Digest.Digest> = Effect.fn(
  "legation-auth/SignOut.fingerprintOf"
)(function* (userId: string) {
  const digest = yield* Digest.Digest;
  const hex = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(`${fingerprintDomain}${userId}`)
  );

  return `legation-auth:sha256:${hex}`;
});

/** How a signed-in session is fingerprinted: {@link fingerprintOf} its user id, unless the app says otherwise. */
export interface FingerprintOptions {
  /**
   * The fingerprint of a signed-in session. Omitted, it is
   * {@link fingerprintOf} of its user id. Whatever it returns must be the same
   * for every session of one user and different between users, and never PII
   * or a credential.
   */
  readonly fingerprint?: (
    subject: SessionSubject
  ) => Effect.Effect<Identity.Fingerprint, never, Digest.Digest>;
}

/**
 * The fingerprint a session stands for: its user's ({@link fingerprintOf}, or
 * `options.fingerprint`), or `Identity.anonymous` when signed out (`None`).
 * The stamp to boot a Client with, `Client.make({ identity })`, under a session
 * that is there. `None` resets a signed-in user's warm replica, and a missing
 * session may only be pending, or have expired.
 */
export const fingerprintOfSession = (
  session: Option.Option<SessionSubject>,
  options?: FingerprintOptions
): Effect.Effect<Identity.Fingerprint, never, Digest.Digest> =>
  Option.match(session, {
    onNone: () => Effect.succeed(Identity.anonymous),
    onSome: options?.fingerprint ?? ((subject) => fingerprintOf(subject.user.id)),
  });

/** Options for {@link onSessionChange}, and part of {@link follow}'s. */
export interface SessionChangeOptions extends FingerprintOptions {
  /**
   * For a Client over several accounts (`Client.make({ accounts })`), what becomes of the last one
   * when another signs in without a sign-out between: `"keep"` its replica open, or `"lock"` it.
   * There is no default: without it such a change fails, and the Client sends nothing until it is
   * made with a choice. A sign-out always locks, and a Client over one replica resets either way.
   */
  readonly last?: Accounts.Last;
}

/** The `BroadcastChannel` {@link follow} uses unless the app names one. */
export const defaultSignOutChannel = "legation-auth/sign-out";

/** Options for {@link follow}. */
export interface FollowOptions extends SessionChangeOptions {
  /**
   * The `BroadcastChannel` on which tabs tell each other of a sign-out. Two apps on one origin that
   * give different people the same user id each name their own. Defaults to
   * {@link defaultSignOutChannel}.
   */
  readonly signOutChannel?: string;
}

/** What one session change did to the replica: the transition `Client.reset` ran, and what it moved. */
export type SessionChange = ClientEngine.ResetOutcome;

/**
 * A session-change listener over a Client: `(previous, next)` with each
 * session as an `Option`. `None` says that a person **signed out**: don't call
 * it with one for a session that expired. It adopts `next`'s
 * fingerprint with `Client.reset`, which compares it with the replica's own
 * stamp — not with `previous` — so a missed or repeated notification can never
 * skip a reset. Unpushed writes of a superseded user are quarantined (see the
 * module docs). Needs effect's `Digest` service for the default fingerprint
 * (`Digest.layerWebCrypto`). Fails as `Client.reset` does, for instance on a Client built
 * with `Client.connect`, whose replica belongs to the engine's host.
 */
export const onSessionChange =
  (client: Client.Client, options?: SessionChangeOptions) =>
  (
    _previous: Option.Option<SessionSubject>,
    next: Option.Option<SessionSubject>
  ): Effect.Effect<SessionChange, ClientView.ClientViewError, Digest.Digest> =>
    Effect.flatMap(fingerprintOfSession(next, options), (identity) => {
      const last = Option.isNone(next) ? "lock" : options?.last;
      return client.reset(identity, last === undefined ? {} : { last });
    });

/**
 * The session store {@link follow} subscribes to, by shape: {@link sessionStoreOf}
 * makes one from effect-auth's `makeSessionAtoms(client).state` Atom, read
 * structurally so this entry imports nothing of effect-auth at runtime. `data`
 * is the signed-in session, `None` when signed out (effect-auth's `null` is
 * converted at that edge); a state still `isPending` is not adopted.
 */
export interface SessionStore {
  readonly get: () => {
    readonly data: Option.Option<SessionSubject>;
    readonly isPending: boolean;
  };
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * A {@link SessionStore} over an Atom in an `AtomRegistry`: pass the registry
 * the app reads effect-auth's session Atoms through and
 * `makeSessionAtoms(client).state`. Subscribing mounts the Atom, so the
 * session read stays live (and refetches on each session-changing call) while
 * {@link follow} runs.
 */
export const sessionStoreOf = (
  registry: AtomRegistry.AtomRegistry,
  state: Atom.Atom<SessionState>
): SessionStore => ({
  get: () => {
    const current = registry.get(state);
    return { data: Option.fromNullishOr(current.data), isPending: current.isPending };
  },
  subscribe: (listener) => registry.subscribe(state, listener),
});

/** How long {@link follow} waits before it tries a failed adoption again, doubling each time. */
const FIRST_RETRY = Duration.seconds(1);
/** How often it does, about four minutes in all: a Client over another engine's host never succeeds. */
const RETRIES = 8;

/** A running {@link follow}. */
export interface Following {
  /**
   * Wait until every change notified so far has been adopted, and return the last one's outcome:
   * `None` before the store has settled once, and where the session ended and nothing was adopted.
   * It fails as that adoption did.
   */
  readonly settled: Effect.Effect<Option.Option<SessionChange>, ClientView.ClientViewError>;
  /**
   * A person signed out: reset the replica to signed out, or lock its account, here and in the
   * other tabs that follow a session for the same user. Yield it once the session is over
   * (`auth.signOut()`), before the next viewer can see the app. Nothing is sent while the store
   * still shows the session.
   */
  readonly signOut: Effect.Effect<SessionChange, ClientView.ClientViewError>;
  /**
   * Whether the session is gone though nobody signed out: the current answer, then each change.
   * While `true` the replica answers reads and takes writes but nothing is sent, so prompt for a
   * sign-in. The same user's sign-in resumes sync where it stopped.
   */
  readonly sessionEnded: Stream.Stream<boolean>;
}

/** What {@link follow} takes in order. */
type Change =
  | { readonly _tag: "Session"; readonly next: Option.Option<SessionSubject> }
  | { readonly _tag: "SignOut" }
  | { readonly _tag: "SignedOutElsewhere"; readonly identity: Identity.Fingerprint };

/** The signed-in user a Client's replica belongs to, if it is one's. */
const ownerOf = (client: Client.Client) =>
  Effect.map(client.identity, (identity) =>
    Option.filter(Option.fromUndefinedOr(identity), (stamp) => stamp !== Identity.anonymous)
  );

type Adoption = Deferred.Deferred<Option.Option<SessionChange>, ClientView.ClientViewError>;

/** Hear of the sign-outs other tabs make, and return how to tell them of one here. */
const signOutsOn = Effect.fnUntraced(function* (
  name: string,
  heard: (identity: Identity.Fingerprint) => void
): Effect.fn.Return<(identity: Identity.Fingerprint) => Effect.Effect<void>, never, Scope.Scope> {
  if (globalThis.BroadcastChannel === undefined) return () => Effect.void;
  const channel = yield* Effect.acquireRelease(
    Effect.sync(() => new BroadcastChannel(name)),
    (opened) => Effect.sync(() => opened.close())
  );

  channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    if (Predicate.isString(data)) heard(data);
  });
  return (identity) => Effect.sync(() => channel.postMessage(identity));
});

/**
 * Keep a Client's replica scoped to an effect-auth client session store for
 * the life of the scope. Every settled session the store notifies, and the one
 * it holds when this starts, is adopted with {@link onSessionChange}, one at a
 * time and in order, with the previous session tracked here.
 *
 * A session that is missing is not a sign-out: a signed-in user's replica stays
 * as it is, {@link Following.sessionEnded} turns `true`, and only
 * {@link Following.signOut}, here or in another tab, resets it.
 *
 * The Client sends nothing (`Client.guardRequests`) while the session has
 * ended, while the store is pending (its first fetch, a refetch in flight) and
 * until a settled session is adopted, since its credentials may be nobody's or
 * already the next user's. Pushes and pulls wait, and go out afterwards; once
 * the session has ended a query answers from the replica, as it does offline.
 *
 * Fingerprints hash with the `Digest` in context, else with
 * `Digest.layerWebCrypto`. An adoption that fails is logged (its error tag
 * only, never the session) and tried again, at growing intervals and on the
 * next notification: the replica's stamp, not the tracked previous session,
 * decides each transition. Closing the scope unsubscribes.
 */
export const follow: (
  client: Client.Client,
  store: SessionStore,
  options?: FollowOptions
) => Effect.Effect<Following, never, Scope.Scope> = Effect.fn("legation-auth/SignOut.follow")(
  function* (client: Client.Client, store: SessionStore, options?: FollowOptions) {
    // Closed while whose credentials a request would carry is not settled, and from the start: a
    // sync loop already running would otherwise send first.
    const adopted = Latch.makeUnsafe(false);
    const sessionEnded = yield* SubscriptionRef.make(false);
    const untilEnded = SubscriptionRef.changes(sessionEnded).pipe(
      Stream.filter((isEnded) => isEnded),
      Stream.runHead,
      Effect.andThen(new TransportError({ message: "The session has ended, so nothing is sent" }))
    );
    yield* client.guardRequests((request) =>
      // A query whose read fails answers from the replica; one that waits answers nobody.
      request === "read" ? Effect.raceFirst(adopted.await, untilEnded) : adopted.await
    );
    // The Digest in context, else WebCrypto's, built once for the scope.
    const digest = yield* Effect.flatMap(Effect.serviceOption(Digest.Digest), (service) =>
      Option.match(service, {
        onSome: Effect.succeed,
        onNone: () =>
          Effect.map(Layer.build(Digest.layerWebCrypto), (built) =>
            Context.get(built, Digest.Digest)
          ),
      })
    );
    const onChange = onSessionChange(client, options);
    const changes = yield* Queue.unbounded<{ readonly change: Change; readonly done: Adoption }>();
    const latest = MutableRef.make(Option.none<Adoption>());
    const previous = yield* Ref.make(Option.none<SessionSubject>());
    // Stands until it is done or someone signs in, whatever the store says meanwhile.
    const isSigningOut = yield* Ref.make(false);

    const offer = (change: Change): Adoption => {
      adopted.closeUnsafe();
      const done: Adoption = Deferred.makeUnsafe();
      MutableRef.set(latest, Option.some(done));
      Queue.offerUnsafe(changes, { change, done });
      return done;
    };
    const notify = (): void => {
      const state = store.get();
      adopted.closeUnsafe();
      if (!state.isPending) offer({ _tag: "Session", next: state.data });
    };
    const tellTabs = yield* signOutsOn(
      options?.signOutChannel ?? defaultSignOutChannel,
      (identity) => void offer({ _tag: "SignedOutElsewhere", identity })
    );

    const adopt = Effect.fnUntraced(function* (next: Option.Option<SessionSubject>) {
      const change = yield* onChange(yield* Ref.getAndSet(previous, next), next).pipe(
        Effect.provideService(Digest.Digest, digest)
      );
      yield* Ref.set(isSigningOut, false);
      yield* SubscriptionRef.set(sessionEnded, false);

      return Option.some(change);
    });
    const signOut = Effect.andThen(Ref.set(isSigningOut, true), adopt(Option.none()));
    const adoptSession = Effect.fnUntraced(function* (next: Option.Option<SessionSubject>) {
      const isKept =
        Option.isNone(next) &&
        !(yield* Ref.get(isSigningOut)) &&
        Option.isSome(yield* ownerOf(client));
      if (!isKept) return yield* adopt(next);
      yield* SubscriptionRef.set(sessionEnded, true);

      return Option.none();
    });
    const signOutHere = Effect.flatMap(
      ownerOf(client),
      Option.match({ onNone: () => Effect.void, onSome: tellTabs })
    ).pipe(Effect.andThen(signOut));
    const take = (change: Change) =>
      Match.valueTags(change, {
        Session: ({ next }) => adoptSession(next),
        SignOut: () => signOutHere,
        SignedOutElsewhere: ({ identity }) =>
          Effect.flatMap(client.identity, (own) =>
            own === identity ? signOut : Effect.succeedNone
          ),
      });
    const attempt = Effect.fnUntraced(function* (change: Change) {
      const exit = yield* Effect.exit(take(change));
      if (Exit.isFailure(exit)) {
        yield* Effect.logWarning("legation-auth: session change not adopted").pipe(
          Effect.annotateLogs({
            error: Option.match(Exit.findErrorOption(exit), {
              onNone: () => "defect",
              onSome: (error) => error._tag,
            }),
          })
        );
      }

      return exit;
    });
    // The replica is shut until an adoption succeeds, so a failed one is tried again.
    const retry = (change: Change, tries = 1): Effect.Effect<boolean> =>
      Effect.sleep(Duration.times(FIRST_RETRY, 2 ** (tries - 1))).pipe(
        Effect.andThen(attempt(change)),
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) || tries === RETRIES
            ? Effect.succeed(Exit.isSuccess(exit))
            : retry(change, tries + 1)
        )
      );
    // After a sign-out the store may still show the session, whose credentials are then in use.
    const maySend = Effect.fnUntraced(function* () {
      const { data, isPending } = store.get();
      const isBehind = Option.isSome(data) && Option.isNone(yield* Ref.get(previous));
      const isEnded = yield* SubscriptionRef.get(sessionEnded);

      return Queue.sizeUnsafe(changes) === 0 && !isPending && !isBehind && !isEnded;
    });
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const { change, done } = yield* Queue.take(changes);
          const exit = yield* attempt(change);
          yield* Deferred.done(done, exit);
          // A newer change replaces a failed one; its own turn adopts it.
          const isAdopted =
            Exit.isSuccess(exit) ||
            (yield* Effect.raceFirst(retry(change), Effect.as(Queue.peek(changes), false)));
          if (isAdopted && (yield* maySend())) yield* adopted.open;
        })
      )
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => store.subscribe(notify)),
      (unsubscribe) => Effect.sync(unsubscribe)
    );
    yield* Effect.sync(notify);

    return {
      settled: Effect.suspend(() =>
        Option.match(MutableRef.get(latest), {
          onNone: () => Effect.succeedNone,
          onSome: Deferred.await,
        })
      ),
      signOut: Effect.suspend(() => Deferred.await(offer({ _tag: "SignOut" }))).pipe(
        Effect.flatMap(Effect.fromOption),
        // A sign-out made here always adopts.
        Effect.catchTag("NoSuchElementError", Effect.die)
      ),
      sessionEnded: Stream.changes(SubscriptionRef.changes(sessionEnded)),
    };
  }
);
