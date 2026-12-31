/**
 * The sessions a devtools server holds: each log that streams to it (a page,
 * a headless client, the sync server) is one session, fed by its socket
 * sink's Wire frames, as Effect UI's devtools server holds its sessions.
 */
import * as Predicate from "effect/Predicate";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ActivityLog } from "@thomasfosterau/legation";

/** One session as {@link Sessions.list} reports it. */
export interface SessionInfo {
  readonly session: string;
  /** Where the log comes from, from its `Hello`; absent when a frame came first. */
  readonly host?: ActivityLog.Host;
  /** Whether its socket is open. A closed session is kept until {@link Options.keepClosed} newer ones close. */
  readonly connected: boolean;
  /** The client group and client of a client engine's session, from its `EngineStarted`. */
  readonly clientGroupId?: string;
  readonly clientId?: string;
  /** How many entries are held. */
  readonly entries: number;
  /** The newest entry's `seq`, or 0 before any. */
  readonly newestSeq: number;
}

/** An entry with the session that recorded it. */
export interface Located {
  readonly session: string;
  readonly entry: ActivityLog.Entry;
}

/** Options for {@link make}. */
export interface Options {
  /** How many entries each session keeps, besides its `EngineStarted`; 1,000 by default. */
  readonly size?: number;
  /** How many closed sessions are kept; 5 by default, as Effect UI's server. */
  readonly keepClosed?: number;
}

/** The sessions a devtools server holds: see {@link make}. */
export interface Sessions {
  /** Take one frame: a `Hello` opens or reopens its session, a `Frame` adds its entry unless the session holds that `seq`. */
  readonly ingest: (wire: ActivityLog.Wire) => void;
  /** Mark a session's socket closed, and forget the oldest closed sessions past `keepClosed`. */
  readonly disconnect: (session: string) => void;
  /** A count bumped on every change, for a waiter to re-check what it waits for. */
  readonly revision: Effect.Effect<number>;
  /** Each new {@link revision}. */
  readonly changes: Stream.Stream<number>;
  /** Every session held, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<SessionInfo>>;
  /** A session's entries, oldest first; empty for an unknown session. */
  readonly entries: (session: string) => Effect.Effect<ReadonlyArray<ActivityLog.Entry>>;
  /** One entry of a session. */
  readonly entry: (session: string, seq: number) => Effect.Effect<Option.Option<ActivityLog.Entry>>;
  /**
   * Where the push a client entry started was handled: for a client's
   * `PushStarted`, each server session's `PushReceived` for the same client
   * group with one of its mutations, and the entries that caused.
   */
  readonly handledBy: (session: string, seq: number) => Effect.Effect<ReadonlyArray<Located>>;
  /**
   * The client pushes a server entry handled: for a `PushReceived`, or an
   * entry it caused, each client session's `PushStarted` that sent one of its
   * mutations.
   */
  readonly pushOf: (session: string, seq: number) => Effect.Effect<ReadonlyArray<Located>>;
  /** A sink that feeds a session in process, without a socket. */
  readonly sink: (hello: {
    readonly session: string;
    readonly host: ActivityLog.Host;
  }) => ActivityLog.Sink;
}

interface Held {
  host: ActivityLog.Host | undefined;
  connected: boolean;
  /** When it closed, in close order, for pruning. */
  closed: number;
  /** When it was first seen, for ordering the list. */
  readonly opened: number;
  started: Option.Option<Extract<ActivityLog.Entry, { readonly _tag: "EngineStarted" }>>;
  readonly bySeq: Map<number, ActivityLog.Entry>;
}

const bySeq = Order.mapInput(Order.Number, (entry: ActivityLog.Entry) => entry.seq);

/** Whether a pushed mutation is one of `ids`, from `clientId` when that is known. */
const pushes = (
  started: Extract<ActivityLog.Entry, { readonly _tag: "PushStarted" }>,
  clientId: string | undefined,
  mutation: { readonly clientId: string; readonly mutationId: number }
): boolean =>
  (clientId === undefined || clientId === mutation.clientId) &&
  started.mutationIds.includes(mutation.mutationId);

/** Make an empty set of sessions, for the scope's lifetime. */
export const make = (options?: Options): Effect.Effect<Sessions, never, Scope.Scope> =>
  Effect.gen(function* () {
    const size = Math.max(1, options?.size ?? ActivityLog.DEFAULT_SIZE);
    const keepClosed = Math.max(0, options?.keepClosed ?? 5);
    const hub = yield* Effect.acquireRelease(PubSub.unbounded<number>(), PubSub.shutdown);
    const held = new Map<string, Held>();
    let revision = 0;
    let opened = 0;
    let closed = 0;

    const changed = () => {
      revision += 1;
      PubSub.publishUnsafe(hub, revision);
    };

    const open = (session: string): Held => {
      const known = held.get(session);
      if (known !== undefined) return known;
      opened += 1;
      const fresh: Held = {
        host: undefined,
        connected: true,
        closed: 0,
        opened,
        started: Option.none(),
        bySeq: new Map(),
      };
      held.set(session, fresh);
      return fresh;
    };

    const add = (session: Held, entry: ActivityLog.Entry) => {
      if (session.bySeq.has(entry.seq)) return false;
      session.bySeq.set(entry.seq, entry);
      if (Predicate.isTagged(entry, "EngineStarted")) session.started = Option.some(entry);
      // Drop the oldest past `size`; the session's start is kept in `started`.
      if (session.bySeq.size > size) {
        const oldest = Math.min(...session.bySeq.keys());
        session.bySeq.delete(oldest);
      }
      return true;
    };

    const ingest = (wire: ActivityLog.Wire) => {
      const session = open(wire.session);
      if (Predicate.isTagged(wire, "Hello")) {
        session.host = wire.host;
        session.connected = true;
        changed();
      } else if (add(session, wire.entry)) changed();
    };

    const disconnect = (name: string) => {
      const session = held.get(name);
      if (session === undefined || !session.connected) return;
      closed += 1;
      session.connected = false;
      session.closed = closed;
      const gone = Array.sort(
        Array.filter(globalThis.Array.from(held), ([, other]) => !other.connected),
        Order.mapInput(Order.Number, ([, other]: readonly [string, Held]) => other.closed)
      );
      Array.forEach(Array.take(gone, Math.max(0, gone.length - keepClosed)), ([key]) => {
        held.delete(key);
      });
      changed();
    };

    const entriesOf = (session: Held | undefined): ReadonlyArray<ActivityLog.Entry> => {
      if (session === undefined) return [];
      const entries = globalThis.Array.from(session.bySeq.values());
      // The start is kept after the buffer drops it.
      const start = Option.filter(session.started, (entry) => !session.bySeq.has(entry.seq));
      return Array.sort(Option.isSome(start) ? [start.value, ...entries] : entries, bySeq);
    };

    const infoOf = (session: string, state: Held): SessionInfo => {
      const entries = entriesOf(state);
      const info: SessionInfo = {
        session,
        connected: state.connected,
        ...Option.match(state.started, {
          onNone: () => ({}),
          onSome: (start) => ({ clientGroupId: start.clientGroupId, clientId: start.clientId }),
        }),
        entries: entries.length,
        newestSeq: Option.match(Array.last(entries), {
          onNone: () => 0,
          onSome: (last) => last.seq,
        }),
      };
      return state.host === undefined ? info : { ...info, host: state.host };
    };

    const find = (session: string, seq: number) =>
      Option.fromUndefinedOr(held.get(session)?.bySeq.get(seq));

    /** Every held entry of every session, with its session. */
    const everywhere = (): ReadonlyArray<Located> =>
      Array.flatMap(globalThis.Array.from(held), ([session, state]) =>
        Array.map(entriesOf(state), (entry) => ({ session, entry }))
      );

    /** A server entry's `PushReceived`: itself, or the one it was caused by. */
    const receivedOf = (session: string, entry: ActivityLog.Entry) =>
      Predicate.isTagged(entry, "PushReceived")
        ? Option.some(entry)
        : Option.flatMap(Option.fromUndefinedOr(entry.cause), (cause) =>
            Option.filter(
              find(session, cause),
              (by): by is Extract<ActivityLog.Entry, { readonly _tag: "PushReceived" }> =>
                Predicate.isTagged(by, "PushReceived")
            )
          );

    const handledBy = (session: string, seq: number): ReadonlyArray<Located> => {
      const state = held.get(session);
      const entry = find(session, seq);
      if (state === undefined || Option.isNone(entry) || entry.value._tag !== "PushStarted")
        return [];
      const started = entry.value;
      if (Option.isNone(state.started)) return [];
      const { clientGroupId, clientId } = state.started.value;
      const pusher = started.clientId ?? clientId;
      const all = everywhere();
      const received = Array.filter(
        all,
        ({ entry: other }) =>
          Predicate.isTagged(other, "PushReceived") &&
          other.clientGroupId === clientGroupId &&
          other.mutations.some((mutation) => pushes(started, pusher, mutation))
      );
      return Array.flatMap(received, (handling) => [
        handling,
        ...Array.filter(
          all,
          ({ session: other, entry: caused }) =>
            other === handling.session && caused.cause === handling.entry.seq
        ),
      ]);
    };

    const pushOf = (session: string, seq: number): ReadonlyArray<Located> =>
      Option.match(
        Option.flatMap(find(session, seq), (entry) => receivedOf(session, entry)),
        {
          onNone: () => [],
          onSome: (received) =>
            Array.flatMap(globalThis.Array.from(held), ([client, state]) =>
              Option.match(state.started, {
                onNone: () => [],
                onSome: (start) =>
                  start.clientGroupId !== received.clientGroupId
                    ? []
                    : Array.filter(
                        entriesOf(state),
                        (entry) =>
                          Predicate.isTagged(entry, "PushStarted") &&
                          received.mutations.some((mutation) =>
                            pushes(entry, entry.clientId ?? start.clientId, mutation)
                          )
                      ).map((entry) => ({ session: client, entry })),
              })
            ),
        }
      );

    return {
      ingest,
      disconnect,
      revision: Effect.sync(() => revision),
      changes: Stream.fromPubSub(hub),
      list: Effect.sync(() =>
        Array.sort(
          globalThis.Array.from(held, ([session, state]) => ({ session, state })),
          Order.flip(Order.mapInput(Order.Number, ({ state }: { state: Held }) => state.opened))
        ).map(({ session, state }) => infoOf(session, state))
      ),
      entries: (session) => Effect.sync(() => entriesOf(held.get(session))),
      entry: (session, seq) => Effect.sync(() => find(session, seq)),
      handledBy: (session, seq) => Effect.sync(() => handledBy(session, seq)),
      pushOf: (session, seq) => Effect.sync(() => pushOf(session, seq)),
      sink: (hello) => {
        ingest({ _tag: "Hello", version: ActivityLog.WIRE_VERSION, ...hello });
        return { record: (entry) => ingest({ _tag: "Frame", session: hello.session, entry }) };
      },
    } satisfies Sessions;
  });
