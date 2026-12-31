/**
 * PushLoop
 *
 * The push half of the client engine: claiming the pending journal (raising
 * the durable sent watermark before a request leaves), sending it in chunks
 * that never take the unpulled tail past its bound, and settling each chunk's
 * acknowledgements and rejections.
 *
 * This module is private.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as ActivityLog from "../../ActivityLog.js";
import type { ClientStore } from "../../ClientStore.js";
import * as Defined from "../../Defined.js";
import { type StoreError, type SyncRejectedError, TransportError } from "../../Errors.js";
import type { ClientGroupId, Mutation, PushRequest, PushResponse } from "../../Protocol.js";
import * as Telemetry from "../../Telemetry.js";
import type { ClientTransport } from "../../Transport.js";
import * as IdentityGate from "../IdentityGate.js";
import type { Events } from "./Events.js";
import type { Overlay } from "./Overlay.js";
import { rebuildFor } from "./Overlay.js";

/** What the push loop reads from the rest of the engine. */
export interface PushLoopDeps {
  readonly store: ClientStore;
  readonly transport: ClientTransport;
  /** Keeps a push's answer with the identity it was sent under. */
  readonly gate: IdentityGate.IdentityGate;
  readonly overlay: Overlay;
  readonly events: Events;
  /** The group to push under, read for each push: an engine over several accounts moves between groups. */
  readonly clientGroupId: Effect.Effect<ClientGroupId>;
  readonly schemaVersion?: string;
  /** `PushRequest.signedIn` as the replica's stamp has it, read for each request. */
  readonly signedIn: Effect.Effect<Pick<PushRequest, "signedIn">, StoreError>;
  /** The unpulled tail's bound, and the length at which a push pulls ahead of it. */
  readonly unpulledLimit: number;
  readonly pullAheadAt: number;
  /**
   * Pushes between reading their pending snapshot and settling it. Owned by the engine, which
   * refuses to compact the journal while it is nonzero.
   */
  readonly inFlight: Ref.Ref<number>;
  /** Track the claimed mutations' states before they are sent. */
  readonly adoptPending: (pending: ReadonlyArray<Mutation>) => Effect.Effect<void>;
  readonly sampleJournalDepth: Effect.Effect<void>;
  /** Settle this client's permanently rejected mutations, and its own applied ones. */
  readonly settleRejected: (response: Pick<PushResponse, "rejected">) => Effect.Effect<void>;
  readonly settleOwnApplied: (
    lastMutationIds: Readonly<Record<string, number>>
  ) => Effect.Effect<void>;
  /**
   * The pull a push runs before a chunk that needs the tail released, and the pull it starts
   * without waiting once the tail reaches `pullAheadAt`. The pull loop is built after the push
   * loop, so the engine passes them suspended.
   */
  readonly pullBetweenChunks: Effect.Effect<void, TransportError | SyncRejectedError | StoreError>;
  readonly pullAhead: Effect.Effect<void>;
  /** The pushable prefix of the pending journal (`ClientEngine.EngineOptions.pushGate`). */
  readonly pushGate: (pending: ReadonlyArray<Mutation>) => Effect.Effect<ReadonlyArray<Mutation>>;
}

/** The client every mutation belongs to, or `undefined` when there are none or several. */
const soleClientId = (mutations: ReadonlyArray<Mutation>): string | undefined => {
  const clientId = mutations[0]?.clientId;
  return Array.every(mutations, (mutation) => mutation.clientId === clientId)
    ? clientId
    : undefined;
};

/** Build the push loop. Its `push` is the engine's, before the version latch and span. */
export const make = Effect.fnUntraced(function* (deps: PushLoopDeps) {
  const { store, overlay, events, inFlight } = deps;
  const lock = overlay.state.lock;

  // Claim the pending set for one push, atomically with respect to compaction: read the
  // snapshot, count the push in flight, and durably raise the sent watermark to the highest id
  // per client in it, before the request can leave. A failed or interrupted round trip does not
  // prove the backend never applied it, so from here on those ids are frozen: compaction may not
  // drop or renumber them. A chunked push claims its whole journal this way, so the chunks it
  // has not sent yet are frozen as well. The counter is released on every path that does not
  // hand the claim to the push body.
  const claimPending: Effect.Effect<ReadonlyArray<Mutation>, StoreError> = Semaphore.withPermit(
    lock,
    Effect.gen(function* () {
      const pending = yield* deps.pushGate(yield* store.pendingMutations);
      yield* deps.adoptPending(pending);
      if (Array.isReadonlyArrayEmpty(pending)) return pending;
      const highest = Array.reduce(pending, new Map<string, number>(), (acc, match) =>
        match.mutationId > (acc.get(match.clientId) ?? 0)
          ? acc.set(match.clientId, match.mutationId)
          : acc
      );
      yield* Ref.update(inFlight, (count) => count + 1);
      yield* Effect.forEach(highest, ([clientId, upTo]) => store.markSent(clientId, upTo), {
        concurrency: 1,
        discard: true,
      }).pipe(Effect.onError(() => Ref.update(inFlight, (count) => count - 1)));

      return pending;
    })
  );

  // The room a chunk may take (a form mutation's local entry takes one too). The bound less the acknowledged tail and the chunks other pushes
  // have sent and not yet settled. Overlapping pushes share it: a chunk reserves its room under
  // the overlay lock, so the tail and the reservations together never exceed the bound, and the
  // reservation is given back when the chunk's acknowledgement or failure has settled, or when
  // the chunk is interrupted (`sendChunk`). The reservation takes no more than `pullAheadAt` and
  // no more than the mutations left to send.
  const reservedRoom = yield* Ref.make(0);
  const reserveChunk = (remaining: number) =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function* () {
        const tail = yield* overlay.tailLocked;
        const room = deps.unpulledLimit - tail.length - (yield* Ref.get(reservedRoom));
        const size = Math.max(0, Math.min(deps.pullAheadAt, room, remaining));
        yield* Ref.update(reservedRoom, (count) => count + size);

        return size;
      })
    );
  const releaseChunk = (size: number) => Ref.update(reservedRoom, (count) => count - size);

  // Settle one chunk's answer.
  const settleChunk = Effect.fnUntraced(function* (response: PushResponse) {
    // Settle permanently-rejected mutations before the ack sweep, so a
    // rejected id reports `rejected` rather than `applied`.
    yield* deps.settleRejected(response);
    // The applied entries keep their overlay effects in the unpulled tail
    // until a pull reports them, so the view does not change here.
    // Only a permanent rejection leaves the overlay now; reveal just those
    // collections.
    const rejected = yield* overlay.acknowledgePushed(response);
    yield* deps.settleOwnApplied(response.lastMutationIds);
    yield* deps.sampleJournalDepth; // the trim changed journal depth
    if (Array.isReadonlyArrayNonEmpty(rejected)) {
      yield* events.publishChange(
        rebuildFor(yield* overlay.collectionsTouchedByMutations(rejected))
      );
    }
  });

  // The body of `pushClaimed`, after `PushStarted`: what it records is caused by that entry.
  const pushSent = Effect.fnUntraced(function* (
    session: IdentityGate.Session,
    pending: ReadonlyArray<Mutation>
  ) {
    // The claimed journal goes out in chunks of at most the pull-ahead threshold, in id order,
    // one request at a time. Each chunk reserves the room the tail leaves (see `reserveChunk`),
    // so a chunk never takes the tail past the bound, and an odd bound, or a push that overlaps
    // another, is covered by the same reservation. Before every chunk after the first, a pull
    // releases the tail the earlier chunks left; a push whose first chunk finds no room pulls
    // first. That pull is awaited, and if it fails the push fails with it, so the unsent entries
    // stay journaled for the next push. Nothing is forked per chunk.
    // Reserve the room, send the chunk it sizes, and give the room back, as one
    // acquire/use/release: the reservation is taken uninterruptibly and released on every exit,
    // so an interrupt cannot leak it. Resolves to the mutations sent from `sent`, or 0 when the
    // room is short.
    const sendChunk = (remaining: number, sent: number) =>
      Effect.acquireUseRelease(
        reserveChunk(remaining),
        (size) =>
          size < 1
            ? Effect.succeed(0)
            : Effect.gen(function* () {
                const clientGroupId = yield* deps.clientGroupId;
                const signedIn = yield* deps.signedIn;
                const response = yield* deps.gate.during(
                  session,
                  deps.transport.push({
                    clientGroupId,
                    mutations: pending.slice(sent, sent + size),
                    ...Defined.fields({ schemaVersion: deps.schemaVersion }),
                    ...signedIn,
                  })
                );
                yield* deps.gate.settle(session, settleChunk(response));

                return size;
              }),
        (size) => releaseChunk(size)
      );
    let sent = 0;
    while (sent < pending.length) {
      const remaining = pending.length - sent;
      if (sent > 0) yield* deps.pullBetweenChunks;
      let size = yield* sendChunk(remaining, sent);
      if (size < 1 && sent === 0) {
        yield* deps.pullBetweenChunks;
        size = yield* sendChunk(remaining, sent);
      }
      // A pull that succeeded but left no room has not released the tail. Sending over it would
      // take the tail past the bound, so the push stops here as it does on a failed pull.
      if (size < 1) {
        return yield* new TransportError({
          message:
            "A pull released no room for the next chunk: the unpulled tail and the chunks other pushes have in flight still fill the bound; the unsent mutations stay journaled",
        });
      }
      sent += size;
    }
    // A tail that has reached half the bound starts a pull ahead of the bound.
    // The push does not wait for it. A push ended early still gets this check.
    if ((yield* Ref.get(overlay.state.unpulled)).length >= deps.pullAheadAt) {
      yield* deps.pullAhead;
    }
    yield* Metric.update(Telemetry.mutationsPushedTotal, sent);
    yield* Metric.update(Telemetry.pushesTotal, 1);
    yield* Metric.update(Telemetry.pushMutations, sent);
    return yield* events.emitEngineEvent({ _tag: "PushCompleted", mutations: sent });
  });

  const pushClaimed = Effect.fn("legation/ClientEngine.pushClaimed")(function* (
    session: IdentityGate.Session,
    pending: ReadonlyArray<Mutation>
  ) {
    const started = yield* events.emitEngineEventSeq(
      { _tag: "PushStarted" },
      pending.map((mutation) => mutation.mutationId),
      soleClientId(pending)
    );
    return yield* pushSent(session, pending).pipe(ActivityLog.causedBy(started));
  });

  // The claim is held for the whole round trip (through the ack sweep) and released on every
  // exit path, including failure and interruption, so a transient push error never wedges the
  // counter.
  const push = IdentityGate.restarting(
    Effect.flatMap(deps.gate.enter, (session) =>
      Effect.acquireUseRelease(
        claimPending,
        (pending) =>
          Array.isReadonlyArrayEmpty(pending) ? Effect.void : pushClaimed(session, pending),
        (pending) =>
          Array.isReadonlyArrayEmpty(pending)
            ? Effect.void
            : Ref.update(inFlight, (count) => count - 1)
      )
    )
  );

  return { push, reserveChunk, releaseChunk };
});
