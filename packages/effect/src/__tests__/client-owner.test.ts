/**
 * Client ids belong to whoever first commits a mutation with them (`ClientOwner`), through the
 * sync server: another signed-in user cannot push under one, while people taking
 * turns on one device, through `client.reset`, each keep their own.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { KeyValueStore } from "effect/persistence";
import {
  Authorization,
  Backend,
  ClientStore,
  Identity,
  MemoryBackend,
  Mutation,
  Transport,
} from "../index.js";
import { ClientEngine, Cvr, InvalidationBus, SyncServer } from "../internal.js";
import { ClientGroupId, MutationId, RowId } from "../Protocol.js";
import { idOf } from "./shapes.js";

const GROUP = ClientGroupId.make("group-shared");
const setNote = Mutation.make("note/set", Schema.Unknown);
const mutators = Mutation.registry([
  {
    mutator: setNote,
    local: (args: { id: string }, writer) => writer.put("notes", RowId.make(args.id), args),
  },
]);

/** A server whose requests all come from whoever `signedIn` holds. */
const makeServer = (principal?: Authorization.IdentityResolver["principal"]) =>
  Effect.gen(function* () {
    const signedIn = yield* Ref.make<unknown>(undefined);
    const backend = yield* MemoryBackend.make(
      MemoryBackend.validatedHandlers([
        MemoryBackend.handler(setNote, (args, writer) =>
          writer.put("notes", RowId.make(idOf(args)), args)
        ),
      ])
    );
    const handler = yield* SyncServer.make.pipe(
      Effect.provideService(Backend.Backend, backend),
      Effect.provideService(
        Authorization.AuthPolicy,
        Authorization.policy(
          { notes: Authorization.allowAll },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Effect.provideService(
        Authorization.IdentityResolver,
        principal === undefined
          ? { resolve: () => Ref.get(signedIn) }
          : { resolve: () => Ref.get(signedIn), principal }
      ),
      Effect.provideService(Cvr.CvrStore, yield* Cvr.makeMemoryStore),
      Effect.provideService(InvalidationBus.InvalidationBus, yield* InvalidationBus.makeInProcess)
    );

    const push = (mutationId: number) =>
      handler.handlePush({
        clientGroupId: GROUP,
        mutations: [
          {
            clientId: "c1",
            mutationId: MutationId.make(mutationId),
            mutator: setNote.name,
            args: { id: `n${mutationId}` },
            createdAt: 0,
          },
        ],
      });
    return { signedIn, handler, backend, push };
  });

describe("a push under another user's client id", () => {
  it.effect("is refused as Forbidden, and leaves the owner's next id unused", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { signedIn, backend, push } = yield* makeServer();
        yield* Ref.set(signedIn, "alice");
        yield* push(1);

        yield* Ref.set(signedIn, "mallory");
        const refused = yield* Effect.flip(push(2));
        expect(refused).toMatchObject({ reason: "Forbidden" });
        expect(refused.message).not.toContain("alice");
        yield* Ref.set(signedIn, undefined);
        expect(yield* Effect.flip(push(2))).toMatchObject({ reason: "Forbidden" });

        yield* Ref.set(signedIn, "alice");
        yield* push(2);
        expect(
          yield* backend.lastMutationIds({ clientGroupId: GROUP, principal: "alice" })
        ).toEqual({ c1: 2 });
      })
    )
  );

  it.effect("claims the id only once a mutation commits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { signedIn, push } = yield* makeServer();
        yield* push(1);
        yield* Ref.set(signedIn, "mallory");
        // A replay, then a gap: neither applies anything.
        yield* push(1);
        yield* Effect.flip(push(9));
        yield* Ref.set(signedIn, undefined);
        yield* push(2);
        yield* Ref.set(signedIn, "alice");
        yield* push(3);
        yield* Ref.set(signedIn, "mallory");
        expect(yield* Effect.flip(push(4))).toMatchObject({ reason: "Forbidden" });
      })
    )
  );

  it.effect("learns nothing of the owner's ledger from a push or a pull", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { signedIn, handler, push } = yield* makeServer();
        yield* Ref.set(signedIn, "alice");
        yield* push(1);
        const pull = handler.handlePull({ clientGroupId: GROUP, subscriptions: [] });
        expect((yield* pull).lastMutationIds).toEqual({ c1: 1 });
        yield* Ref.set(signedIn, "mallory");
        expect((yield* pull).lastMutationIds).toEqual({});
        const empty = yield* handler.handlePush({ clientGroupId: GROUP, mutations: [] });
        expect(empty.lastMutationIds).toEqual({});
      })
    )
  );

  it.effect("is judged by the resolver's principal, not by the identity object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { signedIn, push } = yield* makeServer((identity) => Option.some(idOf(identity)));
        yield* Ref.set(signedIn, { id: "alice", role: "member" });
        yield* push(1);
        yield* Ref.set(signedIn, { id: "alice", role: "admin" });
        yield* push(2);
        yield* Ref.set(signedIn, { id: "mallory", role: "admin" });
        expect(yield* Effect.flip(push(3))).toMatchObject({ reason: "Forbidden" });
      })
    )
  );

  it.effect("is let through, with one warning, when an identity object has no principal", () =>
    Effect.gen(function* () {
      const lines = yield* Ref.make<ReadonlyArray<string>>([]);
      const services = yield* Effect.context();
      const logger = Logger.make(({ message }) =>
        Effect.runSyncWith(services)(Ref.update(lines, (all) => [...all, String(message)]))
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { signedIn, push } = yield* makeServer();
          yield* Ref.set(signedIn, { id: "alice" });
          yield* push(1);
          yield* Ref.set(signedIn, { id: "bob" });
          yield* push(2);
        })
      ).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
      const warnings = (yield* Ref.get(lines)).filter((line) => line.includes("`principal`"));
      expect(warnings).toHaveLength(1);
    })
  );
});

describe("people taking turns on one device", () => {
  layer(KeyValueStore.layerMemory)((scoped) => {
    scoped.effect("each push under their own client id, across sign-ins and sign-outs", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { signedIn, handler, backend } = yield* makeServer();
          const store = yield* ClientStore.makeKeyValue({ identity: Identity.anonymous });
          const engine = yield* ClientEngine.make({
            clientId: "device",
            clientGroupId: GROUP,
            mutators,
          }).pipe(
            Effect.provideService(ClientStore.ClientStore, store),
            Effect.provideService(
              Transport.ClientTransport,
              yield* Transport.makeInMemory(handler, GROUP)
            )
          );
          const write = (id: string) => engine.mutate(setNote.name, { id });
          const signIn = (user: string | undefined) =>
            Ref.set(signedIn, user).pipe(
              Effect.andThen(
                engine.reset(user === undefined ? Identity.anonymous : `sha256:${user}`)
              )
            );

          // Written signed out, pushed by Alice after she signs in.
          yield* write("before-sign-in");
          yield* signIn("alice");
          yield* write("alice-1");
          yield* engine.push;
          // Left unsent by Alice, and held for her.
          yield* write("alice-2");
          // The signed-out client id Alice pushed under is not hers.
          yield* signIn(undefined);
          yield* write("signed-out");
          yield* engine.push;
          yield* signIn("bob");
          yield* write("bob-1");
          yield* engine.push;
          yield* signIn("alice");
          yield* engine.push;

          expect(yield* store.pendingMutations).toEqual([]);
          const ledgerOf = (principal?: string) =>
            backend.lastMutationIds({ clientGroupId: GROUP, principal });
          const anonymous = { [`device#${Identity.keySegment(Identity.anonymous)}`]: 2 };
          expect(yield* ledgerOf()).toEqual(anonymous);
          expect(yield* ledgerOf("alice")).toEqual({
            ...anonymous,
            [`device#${Identity.keySegment("sha256:alice")}`]: 2,
          });
          expect(yield* ledgerOf("bob")).toEqual({
            ...anonymous,
            [`device#${Identity.keySegment("sha256:bob")}`]: 1,
          });
        })
      )
    );
  });
});
