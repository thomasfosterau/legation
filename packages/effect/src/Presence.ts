/**
 * Presence (ADR-0043): who is looking at a row, and their cursor or selection. Never journaled,
 * stored or pulled; lost presence reappears with the next heartbeat.
 */

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import { PresenceRejected, PresenceUnavailable } from "./Errors.js";
import type * as Node from "./Node.js";
import { RowId } from "./Protocol.js";
import type { ClientGroupId, PresenceOp, PresencePeer, PresenceRequest } from "./Protocol.js";
import type { CallError, ClientTransport } from "./Transport.js";

/** The default time a silent peer stays listed. */
export const defaultTtl: Duration.Duration = Duration.seconds(30);

/** The default least time between two state sends for one instance. */
export const defaultThrottle: Duration.Duration = Duration.millis(50);

/** A presence channel, keyed by a row of `collection`. */
export interface Channel<Name extends string = string, A = unknown, E = unknown> {
  readonly name: Name;
  /** The collection whose rows key the channel's instances. */
  readonly collection: string;
  /** The row's identity attribute, which the join's authorisation read filters on. */
  readonly idField: string;
  /** Each peer's state; its encoded form travels as JSON. */
  readonly state: Schema.Codec<A, E>;
  /** How long a silent peer stays listed; peers heartbeat every half of it. */
  readonly ttl: Duration.Duration;
}

/** A channel with its type parameters erased. */
export type AnyChannel = Channel<string, any, any>;

/** The decoded state of a channel's peers. */
export type StateOf<C extends AnyChannel> = C["state"]["Type"];

/**
 * Declare a presence channel on a node: an instance is the channel plus one of the node's rows
 * (the cursors on article `a1`). Joining one is authorised as a read of that row.
 */
export const make = <const Name extends string, A, E>(
  name: Name,
  options: {
    readonly on: Node.AnyNode;
    readonly state: Schema.Codec<A, E>;
    readonly ttl?: Duration.Input;
  }
): Channel<Name, A, E> => ({
  name,
  collection: options.on.type,
  idField: options.on.id,
  state: options.state,
  ttl: options.ttl === undefined ? defaultTtl : Duration.fromInputUnsafe(options.ttl),
});

/**
 * A peer: one tab of one client group. Opaque, since every member of the instance sees it: it never
 * names the client group, which other users must not learn.
 */
export type PeerId = string;

/** A joined channel instance, as {@link join} returns it. */
export interface Handle<A> {
  /** Publish this tab's state; sends are throttled to the latest state. */
  readonly set: (state: A) => Effect.Effect<void>;
  /** Withdraw this tab's state; the tab still observes until its scope closes. */
  readonly leave: Effect.Effect<void>;
  /**
   * The other peers' states, current first, then on every change and expiry. Fails with
   * {@link PresenceRejected} when a renewal finds the row no longer readable.
   */
  readonly observe: Stream.Stream<HashMap.HashMap<PeerId, A>, PresenceRejected>;
}

/** What a client joins over: its carrier and client group. */
export interface Connection {
  readonly transport: ClientTransport;
  /** The client group, or an effect that reads the one in use now. */
  readonly clientGroupId: ClientGroupId | Effect.Effect<ClientGroupId>;
}

/** Options for {@link join}. */
export interface JoinOptions {
  /** The least time between two state sends; defaults to {@link defaultThrottle}. */
  readonly throttle?: Duration.Input;
  /** The tab's slot within its client group; defaults to a random one per join. */
  readonly slot?: string;
}

/** The peer a fixed slot names: the same for each join of one group's slot, and no way back to the group. */
const slotPeer = Effect.fnUntraced(function* (clientGroupId: ClientGroupId, slot: string) {
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest);
  return yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(`legation-presence/v1:${clientGroupId}/${slot}`)
  );
});

interface Seen<A> {
  readonly clock: number;
  readonly state: A;
  readonly seenAt: number;
}

const Forbidden = (error: CallError): boolean =>
  Predicate.isTagged(error, "SyncRejectedError") && error.reason === "Forbidden";

/**
 * Join a channel instance for the scope's life: the join is sent at once, and refused with
 * {@link PresenceRejected} when the row is not readable; a carrier without presence fails with
 * {@link PresenceUnavailable}. Within the scope the tab heartbeats every `ttl / 2` and re-announces
 * when the carrier reconnects; closing the scope leaves. A send the carrier loses is not retried:
 * the next heartbeat repairs it.
 */
export const join: <C extends AnyChannel>(
  connection: Connection,
  channel: C,
  id: string,
  options?: JoinOptions
) => Effect.Effect<Handle<StateOf<C>>, PresenceUnavailable | PresenceRejected, Scope.Scope> =
  Effect.fn("legation/Presence.join")(function* <C extends AnyChannel>(
    connection: Connection,
    channel: C,
    id: string,
    options?: JoinOptions
  ) {
    type A = StateOf<C>;
    const { transport } = connection;
    const clientGroupId = Effect.isEffect(connection.clientGroupId)
      ? yield* connection.clientGroupId
      : connection.clientGroupId;
    const send = transport.presence;
    const frames = transport.presenceFrames;
    if (send === undefined || frames === undefined) {
      return yield* new PresenceUnavailable({
        channel: channel.name,
        message: `Presence channel "${channel.name}": this carrier has no presence`,
      });
    }
    const rowId = RowId.make(id);
    const peer: PeerId =
      options?.slot === undefined
        ? crypto.randomUUID()
        : yield* slotPeer(clientGroupId, options.slot);
    const ttlMillis = Duration.toMillis(channel.ttl);
    const throttle = Duration.fromInputUnsafe(options?.throttle ?? defaultThrottle);
    const decode = Schema.decodeUnknownOption(channel.state);
    const encode = Schema.encodeUnknownOption(channel.state);

    // The id the others see this tab under, as the server's last answer gave it.
    const self = yield* Ref.make<PeerId>(peer);
    const clock = yield* Ref.make(0);
    const current = yield* Ref.make(Option.none<unknown>());
    const peers = yield* SubscriptionRef.make(HashMap.empty<PeerId, Seen<A>>());
    const rejected = yield* Deferred.make<never, PresenceRejected>();
    const dirty = yield* Queue.sliding<void>(1);

    const refusal = new PresenceRejected({
      channel: channel.name,
      id,
      message: `Presence channel "${channel.name}": the row "${id}" is not readable`,
    });

    // The latest clock wins (ADR-0043 rule 5); an equal clock only refreshes the peer's age.
    const merge = (entries: ReadonlyArray<PresencePeer>) =>
      Effect.flatMap(
        Effect.all([Clock.currentTimeMillis, Ref.get(self)], { concurrency: 1 }),
        ([now, mine]) =>
          SubscriptionRef.update(peers, (map) =>
            entries.reduce((next, entry) => {
              if (entry.peer === mine) return next;
              const known = HashMap.get(next, entry.peer);
              if (Option.isSome(known) && entry.clock < known.value.clock) return next;
              if (entry.state === undefined) return HashMap.remove(next, entry.peer);
              return Option.match(decode(entry.state), {
                onNone: () => next,
                onSome: (state) =>
                  HashMap.set(next, entry.peer, {
                    clock: entry.clock,
                    state,
                    seenAt: now - (entry.age ?? 0),
                  }),
              });
            }, map)
          )
      );

    const request = (op: PresenceOp) =>
      Effect.gen(function* () {
        const next = yield* Ref.updateAndGet(clock, (count) => count + 1);
        const message: PresenceRequest = {
          clientGroupId,
          channel: channel.name,
          id: rowId,
          peer,
          clock: next,
          op,
        };
        return yield* send(message);
      }).pipe(
        Effect.tap((response) => {
          const mine = response.self ?? peer;
          // A frame may have listed this tab before the answer that says which one it is.
          return Effect.andThen(
            Ref.set(self, mine),
            SubscriptionRef.updateSome(peers, (map) =>
              HashMap.has(map, mine) ? Option.some(HashMap.remove(map, mine)) : Option.none()
            )
          );
        }),
        Effect.flatMap((response) => merge(response.peers)),
        Effect.catch((error) =>
          Forbidden(error)
            ? Effect.andThen(Deferred.fail(rejected, refusal), Effect.fail(refusal))
            : Effect.logDebug("legation: presence request not delivered", error)
        )
      );

    const announce = Effect.flatMap(Ref.get(current), (state) =>
      Option.match(state, {
        onNone: () => request({ _tag: "Join" }),
        onSome: (encoded) => request({ _tag: "Set", state: encoded }),
      })
    );

    // Listening before the join is sent, so no frame after its answer is missed.
    yield* Stream.runForEach(frames, (frame) =>
      frame.channel === channel.name && frame.id === rowId ? merge(frame.peers) : Effect.void
    ).pipe(
      Effect.retry(Schedule.spaced("1 second")),
      Effect.ignore,
      Effect.forkScoped({ startImmediately: true })
    );
    // The join itself: a refusal fails `join`, a lost one is repaired by the heartbeat.
    yield* announce;
    const quietly = Effect.ignore;
    yield* Queue.take(dirty).pipe(
      Effect.andThen(quietly(announce)),
      Effect.andThen(Effect.sleep(throttle)),
      Effect.forever,
      Effect.forkScoped
    );
    yield* quietly(announce).pipe(
      Effect.delay(Duration.millis(ttlMillis / 2)),
      Effect.forever,
      Effect.forkScoped
    );
    yield* transport.statusChanges.pipe(
      Stream.drop(1),
      Stream.filter((status) => status === "connected"),
      Stream.runForEach(() => quietly(announce)),
      Effect.forkScoped
    );
    yield* Effect.flatMap(Clock.currentTimeMillis, (now) =>
      SubscriptionRef.update(
        peers,
        HashMap.filter((seen) => now - seen.seenAt < ttlMillis)
      )
    ).pipe(
      Effect.delay(Duration.millis(Math.max(1, ttlMillis / 10))),
      Effect.forever,
      Effect.forkScoped
    );
    yield* Effect.addFinalizer(() => quietly(request({ _tag: "Leave" })));

    const handle: Handle<A> = {
      set: (state) =>
        Option.match(encode(state), {
          onNone: () => Effect.logWarning("legation: presence state does not encode", channel.name),
          onSome: (encoded) =>
            Ref.set(current, Option.some(encoded)).pipe(
              Effect.andThen(Queue.offer(dirty, undefined)),
              Effect.asVoid
            ),
        }),
      leave: Ref.set(current, Option.none()).pipe(
        Effect.andThen(quietly(request({ _tag: "Leave" })))
      ),
      observe: SubscriptionRef.changes(peers).pipe(
        Stream.map(HashMap.map((seen) => seen.state)),
        Stream.interruptWhen(Deferred.await(rejected))
      ),
    };
    return handle;
  });
