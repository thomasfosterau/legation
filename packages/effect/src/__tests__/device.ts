/** The device an account's tests run on: its storage, all that is in it, and one that fails. */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Ref from "effect/Ref";
import { KeyValueStore } from "effect/persistence";
import { StoreError } from "../index.js";
import { AtomicKeyValue } from "../internal.js";

/** One device: a store that outlives the app. */
export const onDevice = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Layer.build(Layer.fresh(KeyValueStore.layerMemory)), (context) =>
    Effect.provideContext(self, context)
  ).pipe(Effect.scoped);

/** Every key and value on the device, as text. */
export const everything = Effect.flatMap(KeyValueStore.KeyValueStore, (kv) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder();
    const stored = yield* Effect.forEach(
      yield* kv.keys,
      (key) => Effect.map(kv.getUint8Array(key), (bytes) => `${key} = ${decoder.decode(bytes)}`),
      { concurrency: 1 }
    );

    return stored.join("\n");
  })
);

/** A device whose writes fail after the next `n`, batches included where there are any. */
export const failing = Effect.fnUntraced(function* (hasBatches: boolean) {
  const inner = yield* KeyValueStore.KeyValueStore;
  const left = yield* Ref.make(Number.POSITIVE_INFINITY);

  const spend = (key: string) =>
    Effect.flatMap(
      Ref.updateAndGet(left, (count) => count - 1),
      (count) =>
        count < 0
          ? Effect.fail(
              new KeyValueStore.KeyValueStoreError({ method: "set", message: "disk full", key })
            )
          : Effect.void
    );
  const store = KeyValueStore.make({
    ...inner,
    set: (key, value) => Effect.andThen(spend(key), inner.set(key, value)),
    remove: (key) => Effect.andThen(spend(key), inner.remove(key)),
  });
  const atomic: AtomicKeyValue.AtomicKeyValue = {
    apply: (ops) =>
      Effect.andThen(
        spend("batch"),
        Effect.forEach(
          ops,
          Match.valueTags({
            Set: ({ key, value }) => inner.set(key, value),
            Remove: ({ key }) => inner.remove(key),
          }),
          { concurrency: 1, discard: true }
        )
      ).pipe(Effect.mapError((cause) => new StoreError({ message: "disk full", cause }))),
  };
  return {
    failAfter: (count: number) => Ref.set(left, count),
    on: <A, E, R>(self: Effect.Effect<A, E, R>) => {
      const stored = Effect.provideService(self, KeyValueStore.KeyValueStore, store);
      return hasBatches
        ? Effect.provideService(stored, AtomicKeyValue.AtomicKeyValue, atomic)
        : stored;
    },
  };
});
