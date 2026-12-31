/**
 * An account locked and opened with a passkey, for `passkey-browser.test.ts`, which gives the page a
 * virtual authenticator. Everything goes through IndexedDB, and each `start` is an app that starts.
 */
import { Accounts, Client, Identity, Mutation, Node, Unlock } from "@thomasfosterau/legation";
import { Protocol } from "@thomasfosterau/legation/internal";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";
import { KeyValueStore } from "effect/persistence";
import * as IndexedDbClientStore from "../../IndexedDbClientStore.js";
import * as Passkey from "../../Passkey.js";
import { withLayer } from "../with-layer.js";

const Note = Node.make("notes", { attributes: { text: Schema.String } });
const nodes = Node.registry([Note]);
const Args = Schema.Struct({ id: Schema.String, text: Schema.String });
const mutations = Mutation.registry([
  {
    mutator: Mutation.make("note/set", Args),
    local: (args, writer) => writer.put("notes", Protocol.RowId.make(args.id), args),
  },
]);

const ALICE = "alice";

const start = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
  const accounts = yield* Accounts.open({
    identity,
    unlockWith: [Passkey.passkey, Unlock.recoveryCode],
  });
  const { client, store } = yield* Client.make({ nodes, mutations, accounts, sync: false });

  return { accounts, client, pending: Effect.map(store.pendingMutations, ({ length }) => length) };
});

/** What the app's own registration does, once it asks for a passkey that can unlock. */
const register = Effect.tryPromise({
  try: () =>
    navigator.credentials.create({
      publicKey: {
        challenge: new Uint8Array(32),
        rp: { name: "Test" },
        user: { id: new Uint8Array(16), name: ALICE, displayName: ALICE },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        extensions: Passkey.extensions,
      },
    }),
  catch: String,
});

/** Every key and value on the device, as text. */
const everything = Effect.flatMap(KeyValueStore.KeyValueStore, (kv) =>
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

/** Set a passkey up, lock with it, and open the account as the app next starts. */
export const lockAndUnlock = Effect.gen(function* () {
  yield* register;
  const output = yield* Passkey.ask();
  const raw = Base64.encode(Redacted.value(output));
  const active = yield* Effect.scoped(
    Effect.gen(function* () {
      const { accounts, client } = yield* start(ALICE);
      yield* client.mutate("note/set", { id: "a1", text: "seekrit" });
      yield* accounts.addMethod(Passkey.passkey, output);
      const kept = yield* everything;
      yield* accounts.signOut;

      return kept;
    })
  );
  const locked = yield* everything;
  const opened = yield* Effect.scoped(
    Effect.gen(function* () {
      const { accounts, pending } = yield* start(ALICE);
      const before = yield* pending;
      const { released } = yield* accounts.unlock(Passkey.passkey, yield* Passkey.ask());

      return { before, released, after: yield* pending };
    })
  );

  return {
    ...opened,
    isOutputStored: [active, locked].some((stored) => stored.includes(raw)),
    isReadable: locked.includes("seekrit"),
  };
}).pipe(withLayer(IndexedDbClientStore.layerKeyValueWindow({ database: "passkey" })));

/** Why a passkey of the page's authenticator cannot be set up. */
export const refusal = Effect.andThen(
  register,
  Effect.match(Passkey.ask(), {
    onSuccess: () => "none",
    onFailure: ({ reason }) => reason,
  })
);
