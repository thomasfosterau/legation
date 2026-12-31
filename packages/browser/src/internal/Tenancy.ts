/**
 * Tenancy
 *
 * Which user a tab runs for, and how it learns that someone else has signed in.
 *
 * This module is private.
 */
import { Identity } from "@thomasfosterau/legation";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/**
 * The `BroadcastChannel` name the tabs started for `identity` share. Tabs of
 * two users never hear each other, so neither is served the other's replica.
 * A page that talks to the elected tab without `ElectedHost.run` uses it too.
 */
export const channelNameFor = (channelName: string, identity: Identity.Fingerprint): string =>
  `${channelName}/identity/${Identity.keySegment(identity)}`;

/** How a tab knows it is still running for the user signed in. */
export interface Tenancy {
  /** Who the tab started for. */
  readonly identity: Identity.Fingerprint;
  /** The mirror channel of this tab's user. */
  readonly channelName: string;
  /** Whether the user this tab started for is still the one signed in. */
  readonly current: Effect.Effect<boolean>;
  /** Waits until another tab opens and shows that they no longer are. */
  readonly ended: Effect.Effect<void>;
  /**
   * Tell the group's other tabs this one opened: a tab hosting for a user who has since signed out
   * checks again, and lets go of the lock this one may be waiting for.
   */
  readonly announce: Effect.Effect<void>;
}

/** Read who the tab starts for, and listen for the tabs that open after it. */
export const make = Effect.fnUntraced(function* (
  channelName: string,
  identity: Effect.Effect<Identity.Fingerprint>
): Effect.fn.Return<Tenancy, never, Scope.Scope> {
  const arrivals = yield* Effect.acquireRelease(
    Effect.sync(() => new BroadcastChannel(`${channelName}/arrivals`)),
    (channel) => Effect.sync(() => channel.close())
  );
  // One pending arrival stands for any number: each only asks for a fresh read.
  const arrived = yield* Queue.sliding<void>(1);
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromEventListener<MessageEvent>(arrivals, "message"), () =>
      Queue.offer(arrived, undefined)
    ),
    { startImmediately: true }
  );
  const started = yield* identity;

  const current = Effect.map(identity, (now) => now === started);
  return {
    identity: started,
    announce: Effect.sync(() => arrivals.postMessage("arrived")),
    channelName: channelNameFor(channelName, started),
    current,
    ended: Queue.take(arrived).pipe(
      Effect.andThen(current),
      Effect.repeat({ while: (same) => same }),
      Effect.asVoid
    ),
  };
});

/** The tenancy of an app with no sign-in, which never ends. */
export const unchecked = (channelName: string): Omit<Tenancy, "identity"> => ({
  channelName,
  current: Effect.succeed(true),
  ended: Effect.never,
  announce: Effect.void,
});
