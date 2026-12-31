/**
 * SwitchingView
 *
 * One `ClientView` for a tab whose rows come from one place and then another:
 * another tab's engine, this tab's own, or another account's.
 *
 * This module is private.
 */
import { TransportError } from "@thomasfosterau/legation";
import {
  type ClientView,
  MirrorProtocol,
  Related,
  Subset,
} from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * A `ClientView` over a `SubscriptionRef` of the currently-active view:
 * one-shot calls (`query`/`mutate`/…) always hit whatever is current;
 * `observe`/`observeNamed`/`related` re-subscribe themselves against the
 * new view the moment it changes (`Stream.switchMap`, tearing the old
 * subscription down first — a mirror's own `unsubscribe`/interrupt path);
 * explicit pins (`subscribe`/`subscribeQuery`) have no ongoing stream to
 * redo that for them, so this keeps its own ledger and replays it onto
 * every newly-active view.
 */
export const make = Effect.fnUntraced(function* (
  viewRef: SubscriptionRef.SubscriptionRef<ClientView.ClientView>
): Effect.fn.Return<ClientView.ClientView, never, Scope.Scope> {
  const pinnedSubsets = MutableHashMap.empty<string, Subset.Subset>();
  const pinnedNamed = MutableHashMap.empty<
    string,
    { readonly name: string; readonly args: unknown }
  >();

  // Skip the CURRENT value (already active) and replay pins onto every
  // view this switches to AFTER that.
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.drop(SubscriptionRef.changes(viewRef), 1), (view) =>
      Effect.gen(function* () {
        const subsets = Array.fromIterable(MutableHashMap.values(pinnedSubsets));
        const named = Array.fromIterable(MutableHashMap.values(pinnedNamed));
        yield* Effect.forEach(subsets, (subset) => view.subscribe(subset).pipe(Effect.ignore), {
          concurrency: 1,
          discard: true,
        });
        yield* Effect.forEach(
          named,
          (entry) => view.subscribeQuery(entry.name, entry.args).pipe(Effect.ignore),
          { concurrency: 1, discard: true }
        );
      })
    ).pipe(Effect.ignore)
  );

  const current = SubscriptionRef.get(viewRef);
  const withCurrent = <A, E>(transform: (view: ClientView.ClientView) => Effect.Effect<A, E>) =>
    Effect.flatMap(current, transform);

  return {
    query: (subset) => withCurrent((view) => view.query(subset)),
    observe: (subset) =>
      SubscriptionRef.changes(viewRef).pipe(Stream.switchMap((view) => view.observe(subset))),
    observeChanges: (subset, changeOptions) =>
      SubscriptionRef.changes(viewRef).pipe(
        Stream.switchMap((view) => view.observeChanges(subset, changeOptions))
      ),
    subscribe: (subset) =>
      Effect.sync(() => MutableHashMap.set(pinnedSubsets, Subset.hash(subset), subset)).pipe(
        Effect.andThen(withCurrent((view) => view.subscribe(subset)))
      ),
    unsubscribe: (subset) =>
      Effect.sync(() => MutableHashMap.remove(pinnedSubsets, Subset.hash(subset))).pipe(
        Effect.andThen(withCurrent((view) => view.unsubscribe(subset)))
      ),
    subscribeQuery: (name, args) =>
      Effect.sync(() =>
        MutableHashMap.set(pinnedNamed, MirrorProtocol.namedKey(name, args), { name, args })
      ).pipe(Effect.andThen(withCurrent((view) => view.subscribeQuery(name, args)))),
    unsubscribeQuery: (name, args) =>
      Effect.sync(() =>
        MutableHashMap.remove(pinnedNamed, MirrorProtocol.namedKey(name, args))
      ).pipe(Effect.andThen(withCurrent((view) => view.unsubscribeQuery(name, args)))),
    queryNamed: (name, args) => withCurrent((view) => view.queryNamed(name, args)),
    pulled: (key) => withCurrent((view) => view.pulled(key)),
    // A switch of tier moves every summary, so it is a change of its own.
    pulledChanges: SubscriptionRef.changes(viewRef).pipe(
      Stream.switchMap((view) =>
        Stream.concat(Stream.succeed(undefined), view.pulledChanges ?? Stream.empty)
      )
    ),
    observeNamed: (name, args) =>
      SubscriptionRef.changes(viewRef).pipe(
        Stream.switchMap((view) => view.observeNamed(name, args))
      ),
    related: (registry, collectionName, subset, edges) =>
      Effect.succeed(
        SubscriptionRef.changes(viewRef).pipe(
          Stream.switchMap((view) =>
            Stream.unwrap(view.related(registry, collectionName, subset, edges))
          )
        )
      ),
    queryRelated: (registry, collectionName, subset, edges) =>
      withCurrent((view) =>
        view.queryRelated === undefined
          ? Related.query(view, registry, collectionName, subset, edges)
          : view.queryRelated(registry, collectionName, subset, edges)
      ),
    // A held edge registration has no stream to redo the switch for it:
    // re-pin on every view this switches to (the current one first —
    // `changes` replays it), releasing the previous tier's hold.
    pinEdges: Effect.fnUntraced(function* (registry, collectionName, subset, edges) {
      const scope = yield* Effect.scope;
      const held = yield* Ref.make(Option.none<Scope.Closeable>());
      yield* Effect.forkIn(
        Stream.runForEach(SubscriptionRef.changes(viewRef), (view) =>
          Effect.gen(function* () {
            const previous = yield* Ref.getAndSet(held, Option.none());
            if (Option.isSome(previous)) yield* Scope.close(previous.value, Exit.void);
            const child = yield* Scope.fork(scope);
            yield* view
              .pinEdges(registry, collectionName, subset, edges)
              .pipe(Scope.provide(child));
            yield* Ref.set(held, Option.some(child));
          })
        ).pipe(Effect.ignore),
        scope
      );
    }),
    read: (subsets) =>
      withCurrent((view) =>
        view.read === undefined
          ? Effect.fail(
              new TransportError({
                message: "SwitchingView: no fallthrough read available on this tier",
              })
            )
          : view.read(subsets)
      ),
    mutate: (mutator, args) => withCurrent((view) => view.mutate(mutator, args)),
    mutateWithAck: (mutator, args) => withCurrent((view) => view.mutateWithAck(mutator, args)),
    mutationStates: SubscriptionRef.changes(viewRef).pipe(
      Stream.switchMap((view) => view.mutationStates)
    ),
  };
});
