/**
 * A row that changes between a request's evaluation and its fetch: only the evaluated
 * version was checked against what the reader may see, so the new one is never sent.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Authorization from "../Authorization.js";
import { Backend } from "../Backend.js";
import * as Cvr from "../Cvr.js";
import * as Defined from "../Defined.js";
import * as InvalidationBus from "../InvalidationBus.js";
import * as MemoryBackend from "../MemoryBackend.js";
import * as Mutator from "../Mutator.js";
import * as RowPredicate from "../Predicate.js";
import { ClientGroupId, MutationId, type PatchOp, RowId } from "../Protocol.js";
import * as Subset from "../Subset.js";
import * as SyncServer from "../SyncServer.js";
import { defined } from "./defined.js";

const Post = Schema.Struct({ id: Schema.String, isPublished: Schema.Boolean, body: Schema.String });
const put = Mutator.make("post/put", Post);
const posts = Subset.make({ collection: "posts" });
const reader = ClientGroupId.make("reader");

/** A server whose readers see published posts, with writes to land before the next `getRows` calls. */
const makeServer = Effect.fn("makeServer")(function* () {
  const inner = yield* MemoryBackend.make(
    MemoryBackend.validatedHandlers([
      MemoryBackend.handler(put, (args, writer) => writer.put("posts", RowId.make(args.id), args)),
    ])
  );
  const lastId = yield* Ref.make(0);
  const write = (isPublished: boolean, body: string) =>
    Effect.gen(function* () {
      const mutationId = MutationId.make(yield* Ref.updateAndGet(lastId, (count) => count + 1));
      yield* inner.applyMutations({ clientGroupId: ClientGroupId.make("writer") }, [
        {
          clientId: "w",
          mutationId,
          mutator: put.name,
          args: { id: "1", isPublished, body },
          createdAt: 0,
        },
      ]);
    }).pipe(Effect.orDie);
  const landing = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
  const backend: Backend = {
    ...inner,
    getRows: (context, collection, ids) =>
      Ref.modify(landing, ([next, ...rest]) => [next ?? Effect.void, rest] as const).pipe(
        Effect.flatten,
        Effect.andThen(inner.getRows(context, collection, ids))
      ),
  };
  const services = yield* Layer.build(
    Layer.mergeAll(
      Layer.succeed(Backend)(backend),
      Layer.succeed(Authorization.AuthPolicy)(
        Authorization.policy(
          { posts: () => Effect.succeed(RowPredicate.eq("isPublished", true)) },
          { collections: Authorization.filtersUnchecked }
        )
      ),
      Layer.effect(Cvr.CvrStore)(Cvr.makeMemoryStore),
      InvalidationBus.layerInProcess
    )
  );
  const handler = yield* SyncServer.make.pipe(Effect.provideContext(services));

  return { handler, write, landing };
});

const bodies = (patch: ReadonlyArray<PatchOp>) =>
  patch.flatMap((op) =>
    Predicate.isTagged(op, "Put") ? [Schema.decodeUnknownSync(Post)(op.value).body] : []
  );
/** More changes than a request makes attempts, each hiding the row and showing it again. */
const restless = (write: (isPublished: boolean, body: string) => Effect.Effect<void>) =>
  Array.from({ length: 6 }, () => Effect.andThen(write(false, "secret"), write(true, "shown")));

describe("a row changed between evaluation and fetch", () => {
  it.effect("a pull and a read evaluate again, and leave out the row now hidden", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, write, landing } = yield* makeServer();
        const pull = handler.handlePull({ clientGroupId: reader, subscriptions: [posts] });
        const read = handler.handleRead({ clientGroupId: reader, subsets: [posts] });
        yield* write(true, "public");
        yield* Ref.set(landing, [write(false, "secret")]);
        expect((yield* pull).patch).toEqual([]);
        yield* write(true, "public");
        yield* Ref.set(landing, [write(false, "secret")]);
        expect((yield* read).rows).toEqual([]);
      })
    )
  );

  it.effect(
    "a pull the row never settles for keeps what the client holds, and repairs it next",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { handler, write, landing } = yield* makeServer();
          const pull = (cookie?: string) =>
            handler.handlePull({
              clientGroupId: reader,
              subscriptions: [posts],
              ...Defined.fields({ cookie }),
            });
          yield* write(true, "first");
          const first = yield* pull();
          yield* write(true, "second");
          yield* Ref.set(landing, restless(write));
          const unsettled = yield* pull(first.cookie);
          expect(unsettled.patch).toEqual([]);
          // The client still holds `first`, so the row's removal reaches it.
          yield* Ref.set(landing, []);
          yield* write(false, "secret");
          expect((yield* pull(unsettled.cookie)).patch).toEqual([
            { _tag: "Del", collection: "posts", id: "1" },
          ]);
        })
      )
  );

  it.effect("a shared pull never sends the hidden version, and its reader starts over", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, write, landing } = yield* makeServer();
        const pull = (cookie?: string) =>
          defined(handler.handleSharedPull)({ subscription: posts, ...Defined.fields({ cookie }) });
        yield* write(true, "public");
        yield* Ref.set(landing, restless(write));
        const unsettled = yield* pull();
        expect(unsettled.patch).toEqual([]);
        yield* Ref.set(landing, []);
        const settled = yield* pull(unsettled.cookie);
        expect(settled.patch[0]).toEqual({ _tag: "Clear" });
        expect(bodies(settled.patch)).toEqual(["shown"]);
      })
    )
  );
});
