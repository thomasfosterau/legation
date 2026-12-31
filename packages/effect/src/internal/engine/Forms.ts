/**
 * Forms
 *
 * The client half of an enhanced form submit (ADR-0030 §4). The entry is
 * overlaid under the form client's id but never journaled: the form action
 * delivers it. It holds one place of the unpulled tail's bound from the start,
 * so parking it on acknowledgement never takes the tail past the bound. A pull
 * that covers the form client releases it from the tail as it releases a
 * pushed mutation.
 *
 * This module is private.
 */

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type { FormClient, FormSubmission, ViewChange } from "../../ClientEngine.js";
import type { ClientStore } from "../../ClientStore.js";
import type { StoreError } from "../../Errors.js";
import type { Mutation } from "../../Protocol.js";
import type { Overlay, OverlayBase } from "./Overlay.js";
import { REBUILD } from "./Overlay.js";

/** What form submissions need from the engine around them. */
interface FormsDeps {
  readonly store: Pick<ClientStore, "parkUnpulled">;
  readonly overlay: Pick<Overlay, "state" | "tailLocked" | "journalLocked" | "applyMutationLocked">;
  /** Reserves up to `n` places of the tail's bound; answers how many it took. */
  readonly reserveChunk: (n: number) => Effect.Effect<number, StoreError>;
  readonly releaseChunk: (n: number) => Effect.Effect<void>;
  readonly publishChange: (change: ViewChange) => Effect.Effect<void>;
  /** Starts a pull in the background, so the view shows the server's ruling. */
  readonly signalPull: Effect.Effect<void>;
}

/** A form mutation's args in both forms: `encoded` as the tail persists them, `decoded` as the local handler runs on. */
interface FormArgs {
  readonly encoded: unknown;
  readonly decoded: unknown;
}

/** Builds `begin`, which overlays a form submission and answers the handle that ends it. */
export const make = (deps: FormsDeps) => {
  const { overlay } = deps;
  const { lock, cache, formsInFlight, unpulled } = overlay.state;

  return {
    begin: Effect.fn("legation/ClientEngine.beginForm")(function* (
      form: FormClient,
      mutator: string,
      args: FormArgs
    ) {
      const entry: Mutation = {
        clientId: form.clientId,
        mutationId: form.mutationId,
        mutator,
        args: args.encoded,
        createdAt: yield* Clock.currentTimeMillis,
      };
      const reserved = yield* deps.reserveChunk(1);
      const change = yield* Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          const cachedBefore = yield* Ref.get(cache);
          const base: OverlayBase = Option.isNone(cachedBefore)
            ? { _tag: "Cold", journalBefore: yield* overlay.journalLocked }
            : { _tag: "Warm", view: cachedBefore.value };
          yield* Ref.update(formsInFlight, (forms) => [...forms, entry]);
          return yield* overlay.applyMutationLocked(mutator, args.encoded, args.decoded, base);
        })
      ).pipe(Effect.onError(() => deps.releaseChunk(reserved)));
      yield* deps.publishChange(change);
      const open = yield* Ref.make(true);

      // End the entry once: take it out of the in-flight list, park it when
      // `park` and it holds a place, give the place back, and pull.
      const end = Effect.fnUntraced(function* (park: boolean) {
        if (!(yield* Ref.getAndSet(open, false))) return;
        // Whether parking succeeds or the store fails it, the entry has
        // left the in-flight list: rebuild the overlay and pull, so a
        // failed park shows the server's state rather than a stale overlay.
        yield* Semaphore.withPermit(
          lock,
          Effect.gen(function* () {
            const inFlight = yield* Ref.getAndUpdate(formsInFlight, (forms) =>
              forms.filter((match) => match !== entry)
            );
            // An entry an identity reset took out is the last user's: never parked for this one.
            if (park && reserved > 0 && inFlight.includes(entry)) {
              const held = yield* overlay.tailLocked;
              yield* deps.store.parkUnpulled([entry]);
              yield* Ref.set(unpulled, [...held, entry]);
            }
          }).pipe(Effect.ensuring(Ref.set(cache, Option.none())))
        ).pipe(
          Effect.ensuring(
            deps
              .releaseChunk(reserved)
              .pipe(Effect.andThen(deps.publishChange(REBUILD)), Effect.andThen(deps.signalPull))
          )
        );
      });
      const submission: FormSubmission = {
        form,
        settle: (ruling) => end(ruling.phase === "acknowledged"),
        abandon: end(false).pipe(Effect.ignore),
      };
      return submission;
    }),
  };
};

/** Form submissions over the engine's overlay. */
export type Forms = ReturnType<typeof make>;
