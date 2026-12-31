/** A sync server whose notes belong to whoever made them, for the tests of several accounts. */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Order from "effect/Order";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  type Accounts,
  Authorization,
  AuthorizationError,
  Backend,
  Identity,
  MemoryBackend,
  Mutation,
  Node,
  Predicate,
  Query,
  Transport,
} from "../index.js";
import { Cvr, InvalidationBus, Subset, SyncServer } from "../internal.js";
import { RowId } from "../Protocol.js";

const Note = Node.make("notes", { attributes: { owner: Schema.String } });
export const nodes = Node.registry([Note]);
const NoteArgs = Schema.Struct({ id: Schema.String, owner: Schema.String });
const noteSet = Mutation.make("note/set", NoteArgs);
export const mutations = Mutation.registry([
  { mutator: noteSet, local: (args, writer) => writer.put("notes", RowId.make(args.id), args) },
]);
export const notes = { collection: "notes" };

/** One note by its id, as a named query. */
const byId = Query.make("notes/byId", Schema.Struct({ id: Schema.String }));
const oneNote = ({ id }: { readonly id: string }) =>
  Subset.make({ collection: "notes", where: Predicate.eq("id", id) });
export const queries = Query.registry([{ query: byId, local: oneNote }]);

export const noteId = (args: unknown) => Schema.decodeUnknownSync(NoteArgs)(args).id;
export const sortedIds = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> =>
  Array.sort(
    Array.map(rows, ({ id }) => id),
    Order.String
  );

export const ALICE = "alice";
export const BOB = "bob";

export interface Seen {
  readonly kind: "open" | "pull" | "push";
  readonly by: Identity.Fingerprint;
  readonly group: string;
  /** The ids of the notes a push writes. */
  readonly notes?: ReadonlyArray<unknown>;
}

/** A server that shows each account its own notes, and the connections and requests it saw. */
export const makeServer = Effect.fnUntraced(function* () {
  const backend = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(noteSet, (args, writer) =>
        writer.put("notes", RowId.make(args.id), args)
      ),
    ])
  );
  const cvrs = yield* Cvr.makeMemoryStore;
  const bus = yield* InvalidationBus.makeInProcess;
  const seen = yield* Ref.make<ReadonlyArray<Seen>>([]);
  const revoked = yield* Ref.make(HashSet.empty<Identity.Fingerprint>());

  const see = (entry: Seen) => Ref.update(seen, Array.append(entry));
  const transport = Effect.fnUntraced(function* ({ identity, clientGroupId }: Accounts.Connecting) {
    const handler = yield* SyncServer.make.pipe(
      Effect.provideService(Backend.Backend, backend),
      Effect.provideService(
        Authorization.AuthPolicy,
        Authorization.policy(
          { notes: () => Effect.succeed(Predicate.eq("owner", identity)) },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Effect.provideService(Authorization.IdentityResolver, {
        resolve: () =>
          Effect.flatMap(Ref.get(revoked), (all) =>
            HashSet.has(all, identity)
              ? Effect.fail(new AuthorizationError({ message: "session over" }))
              : Effect.succeed(identity === Identity.anonymous ? undefined : identity)
          ),
      }),
      Effect.provideService(
        Query.QueryResolver,
        Query.resolver([{ query: byId, server: (args) => Effect.succeed(oneNote(args)) }])
      ),
      Effect.provideService(Cvr.CvrStore, cvrs),
      Effect.provideService(InvalidationBus.InvalidationBus, bus)
    );
    const inner = yield* Transport.makeInMemory(handler, clientGroupId);
    yield* see({ kind: "open", by: identity, group: clientGroupId });

    const carrier: Transport.ClientTransport = {
      ...inner,
      pull: (request) =>
        Effect.andThen(
          see({ kind: "pull", by: identity, group: request.clientGroupId }),
          inner.pull(request)
        ),
      push: (request) =>
        Effect.andThen(
          see({
            kind: "push",
            by: identity,
            group: request.clientGroupId,
            notes: request.mutations.map((mutation) => noteId(mutation.args)),
          }),
          inner.push(request)
        ),
    };
    return carrier;
  });
  return {
    transport,
    seen: Ref.getAndSet(seen, []),
    /** Refuse an account's credentials from now on. */
    revoke: (identity: Identity.Fingerprint) => Ref.update(revoked, HashSet.add(identity)),
    /** Accept them again. */
    restore: (identity: Identity.Fingerprint) => Ref.update(revoked, HashSet.remove(identity)),
  };
});
