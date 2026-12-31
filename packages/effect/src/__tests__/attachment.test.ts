/**
 * Offline attachments (ADR-0039): the queue's state machine, the journal hold
 * through the engine's push gate, and a failed upload dropping its mutation.
 */
import { expect, layer } from "@effect/vitest";
import * as Array from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { KeyValueStore } from "effect/persistence";
import * as Attachment from "../Attachment.js";
import * as ClientEngine from "../ClientEngine.js";
import * as ClientStore from "../ClientStore.js";
import * as Identity from "../Identity.js";
import * as Mutator from "../Mutator.js";
import { ClientGroupId, type Mutation, MutationId, type PushRequest, RowId } from "../Protocol.js";
import * as Transport from "../Transport.js";

const Image = Attachment.make("images", { maxBytes: 16, mediaTypes: ["image/*"] });
const png = (count: number): Attachment.Blob => ({
  bytes: new Uint8Array(Array.makeBy(count, (index) => index)),
  mediaType: "image/png",
});

// The suites share one memory store, so each queue takes a key prefix of its own.
const fresh = () => `test-${crypto.randomUUID()}/`;

const queueWith = (options?: Partial<Attachment.QueueOptions>) =>
  Effect.gen(function* () {
    const remote = yield* Attachment.memoryRemote;
    const queue = yield* Attachment.makeQueue({
      types: [Image],
      remote,
      prefix: fresh(),
      ...options,
    });

    return { queue, remote };
  });

const mutation = (mutationId: number, args: Mutation["args"]): Mutation => ({
  clientId: "c",
  mutationId: MutationId.make(mutationId),
  mutator: "post/set",
  args,
  createdAt: 0,
});

const stateOf = (queue: Attachment.Queue, id: Attachment.Id) =>
  queue.record(id).pipe(Effect.map(Option.map((result) => result.state)));

/** An `httpRemote` whose every request fails with `reason`. */
const failing = (reason: HttpClientError.HttpClientErrorReason) =>
  Attachment.httpRemote({ url: "https://files.test" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.fail(new HttpClientError.HttpClientError({ reason })))
    )
  );

layer(KeyValueStore.layerMemory)("Attachment.Queue", (it) => {
  it.effect("put refuses a file over the size limit or of another media type", () =>
    Effect.gen(function* () {
      const { queue } = yield* queueWith();
      const big = yield* Effect.flip(queue.put(Image, png(17)));
      const text = yield* Effect.flip(queue.put(Image, { ...png(2), mediaType: "text/plain" }));
      const other = yield* Effect.flip(queue.put(Attachment.make("docs"), png(2)));
      expect([big.reason, text.reason, other.reason]).toEqual([
        "TooLarge",
        "MediaType",
        "UnknownType",
      ]);
    })
  );

  it.effect("holds the journal from the first mutation naming an unfinished upload", () =>
    Effect.gen(function* () {
      const { queue } = yield* queueWith();
      const id = yield* queue.put(Image, png(4));
      const pending = [
        mutation(1, { title: "a" }),
        mutation(2, { post: { cover: id } }),
        mutation(3, { title: "c" }),
      ];
      expect(Array.map(yield* queue.gate(pending), (match) => match.mutationId)).toEqual([1]);
      yield* queue.sync;
      expect(yield* stateOf(queue, id)).toEqual(Option.some("synced"));
      expect(Array.map(yield* queue.gate(pending), (match) => match.mutationId)).toEqual([1, 2, 3]);
    })
  );

  it.effect("a transient upload failure retries; past maxAttempts the upload fails", () =>
    Effect.gen(function* () {
      const memory = yield* Attachment.memoryRemote;
      const attempts = yield* Ref.make(0);
      const remote: Attachment.RemoteBlobStore = {
        ...memory,
        upload: () =>
          Ref.update(attempts, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(new Attachment.RemoteBlobError({ transient: true, message: "503" }))
            )
          ),
      };
      const queue = yield* Attachment.makeQueue({
        types: [Image],
        remote,
        maxAttempts: 2,
        prefix: fresh(),
      });
      const id = yield* queue.put(Image, png(4));
      yield* queue.sync;
      expect(yield* stateOf(queue, id)).toEqual(Option.some("queuedUpload"));
      yield* queue.sync;
      expect(yield* stateOf(queue, id)).toEqual(Option.some("failed"));
      expect(yield* Ref.get(attempts)).toBe(2);
      expect(yield* queue.failedIn([mutation(1, { x: 1 }), mutation(2, [id])])).toEqual([2]);
    })
  );

  it.effect("an unreachable server never uses up an upload's attempts", () =>
    Effect.gen(function* () {
      const memory = yield* Attachment.memoryRemote;
      const online = yield* Ref.make(false);
      const { queue } = yield* queueWith({
        maxAttempts: 1,
        remote: {
          ...memory,
          upload: (id, blob) =>
            Ref.get(online).pipe(
              Effect.flatMap((up) =>
                up
                  ? memory.upload(id, blob)
                  : Effect.fail(
                      new Attachment.RemoteBlobError({
                        transient: true,
                        unreachable: true,
                        message: "offline",
                      })
                    )
              )
            ),
        },
      });
      const id = yield* queue.put(Image, png(4));
      yield* Effect.repeat(queue.sync, { times: 9 });
      expect(yield* stateOf(queue, id)).toEqual(Option.some("queuedUpload"));
      yield* Ref.set(online, true);
      yield* queue.sync;
      expect(yield* stateOf(queue, id)).toEqual(Option.some("synced"));
    })
  );

  it.effect(
    "httpRemote calls a request no server answered unreachable, and an answered one not",
    () =>
      Effect.gen(function* () {
        const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
        const request = HttpClientRequest.put("https://files.test");
        const answered = (status: number) =>
          new HttpClientError.StatusCodeError({
            request,
            response: HttpClientResponse.fromWeb(request, new Response(null, { status })),
          });
        const outcome = (reason: HttpClientError.HttpClientErrorReason) =>
          failing(reason).pipe(
            Effect.flatMap((remote) => Effect.flip(remote.upload(id, png(1)))),
            Effect.map((error) => [error.transient, error.unreachable === true])
          );
        expect(yield* outcome(new HttpClientError.TransportError({ request }))).toEqual([
          true,
          true,
        ]);
        expect(yield* outcome(answered(503))).toEqual([true, false]);
        expect(yield* outcome(answered(403))).toEqual([false, false]);
      })
  );

  it.effect("a queue sees what another context's queue over the same store wrote", () =>
    Effect.gen(function* () {
      const remote = yield* Attachment.memoryRemote;
      const prefix = fresh();
      const worker = yield* Attachment.makeQueue({ types: [Image], remote, prefix });
      const tab = yield* Attachment.makeQueue({ types: [Image], remote, prefix });
      const id = yield* tab.put(Image, png(4));
      const pending = [mutation(1, { cover: id })];
      // The worker holds the mutation though it has not loaded the tab's record.
      expect(yield* worker.gate(pending)).toEqual([]);
      // Nor does it take the tab's unsent file for one to download.
      yield* worker.reconcile(HashSet.make(id));
      expect(yield* stateOf(worker, id)).toEqual(Option.some("queuedUpload"));
      yield* worker.sync;
      expect(yield* worker.gate(pending)).toEqual(pending);
      // The tab's read keeps the state the worker moved it to.
      yield* tab.get(id);
      expect(yield* stateOf(tab, id)).toEqual(Option.some("synced"));
      // A delete in the tab reaches the worker's next round.
      yield* tab.remove(id);
      yield* worker.reload;
      yield* worker.sync;
      expect(HashMap.size(yield* Ref.get(remote.objects))).toBe(0);
    })
  );

  it.effect("downloads what rows reference and archives what they no longer do", () =>
    Effect.gen(function* () {
      const remote = yield* Attachment.memoryRemote;
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
      yield* remote.upload(id, png(3));
      const queue = yield* Attachment.makeQueue({ types: [Image], remote, prefix: fresh() });

      yield* queue.reconcile(HashSet.make(id));
      expect(yield* stateOf(queue, id)).toEqual(Option.some("queuedDownload"));
      yield* queue.sync;
      expect(Option.map(yield* queue.get(id), (blob) => blob.bytes.length)).toEqual(Option.some(3));

      yield* queue.reconcile(HashSet.empty());
      expect(yield* stateOf(queue, id)).toEqual(Option.some("archived"));
      yield* queue.reconcile(HashSet.make(id));
      expect(yield* stateOf(queue, id)).toEqual(Option.some("synced"));
    })
  );

  it("takes only a well-formed id of a field's own type", () => {
    const uuid = crypto.randomUUID();
    const isImage = Schema.is(Attachment.Ref(Image));
    expect(isImage(`att:images:${uuid}`)).toBe(true);
    expect(isImage(`att:docs:${uuid}`)).toBe(false);
    expect(
      ["att:images:x", `att:images:${uuid}/../y`, "att::", `att:\ud800:${uuid}`].filter(
        Attachment.isId
      )
    ).toEqual([]);
  });

  it.effect("downloads nothing a row names of a type the queue does not know", () =>
    Effect.gen(function* () {
      const { queue } = yield* queueWith();
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:other:${crypto.randomUUID()}`);
      yield* queue.reconcile(HashSet.make(id, "att:images:not-a-uuid"));
      expect(yield* stateOf(queue, id)).toEqual(Option.none());
      yield* queue.sync;
    })
  );

  it.effect.each([
    { name: "over its type's size", blob: png(17) },
    { name: "of a media type its type refuses", blob: { ...png(2), mediaType: "text/html" } },
  ])("keeps no downloaded file $name", ({ blob }) =>
    Effect.gen(function* () {
      const { queue, remote } = yield* queueWith();
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
      yield* remote.upload(id, blob);
      yield* queue.reconcile(HashSet.make(id));
      yield* queue.sync;
      expect(yield* queue.get(id)).toEqual(Option.none());
    })
  );

  it.effect("httpRemote stops reading a body at the size asked for", () =>
    Effect.gen(function* () {
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
      const sent = yield* Ref.make(0);
      const endless = Stream.fromEffectRepeat(
        Effect.as(
          Ref.update(sent, (count) => count + 1),
          new Uint8Array(8)
        )
      );
      const client = HttpClient.make((request) =>
        Effect.map(Stream.toReadableStreamEffect(endless), (body) =>
          HttpClientResponse.fromWeb(request, new Response(body))
        )
      );
      const remote = yield* Attachment.httpRemote({ url: "https://files.test" }).pipe(
        Effect.provideService(HttpClient.HttpClient, client)
      );
      const error = yield* Effect.flip(remote.download(id, { maxBytes: 16 }));
      expect(error.transient).toBe(false);
      expect(yield* Ref.get(sent)).toBeLessThan(10);
    })
  );

  it.effect("gives up on a file this device has no room for", () =>
    Effect.gen(function* () {
      const inner = yield* KeyValueStore.KeyValueStore;
      const remote = yield* Attachment.memoryRemote;
      const downloads = yield* Ref.make(0);
      const queue = yield* Attachment.makeQueue({
        types: [Image],
        maxAttempts: 2,
        prefix: fresh(),
        remote: {
          ...remote,
          download: (id) =>
            Effect.andThen(
              Ref.update(downloads, (count) => count + 1),
              remote.download(id)
            ),
        },
      }).pipe(
        Effect.provideService(KeyValueStore.KeyValueStore, {
          ...inner,
          set: (key, value) =>
            Predicate.isString(value)
              ? inner.set(key, value)
              : Effect.fail(
                  new KeyValueStore.KeyValueStoreError({ message: "full", method: "set", key })
                ),
        })
      );
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
      yield* remote.upload(id, png(3));
      yield* queue.reconcile(HashSet.make(id));
      yield* Effect.repeat(queue.sync, { times: 5 });
      expect(yield* Ref.get(downloads)).toBe(2);
    })
  );

  it.effect("evicts the least recently used archived files past the cache limit", () =>
    Effect.gen(function* () {
      const remote = yield* Attachment.memoryRemote;
      const queue = yield* Attachment.makeQueue({
        types: [Image],
        remote,
        archivedCacheLimit: 10,
        prefix: fresh(),
      });
      const putThenWait = queue.put(Image, png(6)).pipe(Effect.tap(TestClock.adjust("1 second")));
      const oldest = yield* putThenWait;
      const middle = yield* putThenWait;
      const newest = yield* putThenWait;
      const pendingUpload = yield* queue.put(Image, png(6));
      yield* queue.sync; // uploads all four
      yield* TestClock.adjust("1 second");
      yield* queue.get(middle); // touches the middle one
      // Only the queued upload is still referenced (by a pending mutation, say).
      yield* queue.reconcile(HashSet.make(pendingUpload));
      yield* queue.sync;
      // 18 archived bytes over a 10-byte limit: evict oldest first, then the next oldest
      // untouched one, leaving the recently read one.
      expect(yield* stateOf(queue, oldest)).toEqual(Option.none());
      expect(yield* stateOf(queue, newest)).toEqual(Option.none());
      expect(yield* stateOf(queue, middle)).toEqual(Option.some("archived"));
      expect(yield* stateOf(queue, pendingUpload)).toEqual(Option.some("synced"));
    })
  );

  it.effect("records and bytes survive a restart over the same store", () =>
    Effect.gen(function* () {
      const remote = yield* Attachment.memoryRemote;
      const prefix = fresh();
      const first = yield* Attachment.makeQueue({ types: [Image], remote, prefix });
      const id = yield* first.put(Image, png(5));
      const second = yield* Attachment.makeQueue({ types: [Image], remote, prefix });
      expect(yield* stateOf(second, id)).toEqual(Option.some("queuedUpload"));
      yield* second.sync;
      expect(HashMap.has(yield* Ref.get(remote.objects), id)).toBe(true);
    })
  );

  it.effect("remove deletes the remote copy on the next sync", () =>
    Effect.gen(function* () {
      const { queue, remote } = yield* queueWith();
      const id = yield* queue.put(Image, png(2));
      yield* queue.sync;
      yield* queue.remove(id);
      expect(yield* queue.get(id)).toEqual(Option.none());
      yield* queue.sync;
      expect(HashMap.size(yield* Ref.get(remote.objects))).toBe(0);
      expect(yield* queue.record(id)).toEqual(Option.none());
    })
  );
});

/** The files the store holds under `prefix`, by id. */
const filesUnder = (prefix: string) =>
  Effect.flatMap(KeyValueStore.KeyValueStore, (kv) => kv.keys).pipe(
    Effect.map((keys) =>
      keys
        .filter((key) => key.startsWith(`${prefix}blob/`))
        .map((key) => key.slice(`${prefix}blob/`.length))
        .toSorted()
    )
  );

layer(KeyValueStore.layerMemory)("Attachment.Queue across identities", (it) => {
  const ALICE = "sha256:alice";
  const BOB = "sha256:bob";

  it.effect("another identity finds no file; unsent ones come back with their owner", () =>
    Effect.gen(function* () {
      const prefix = fresh();
      const { queue, remote } = yield* queueWith({ prefix });
      yield* queue.adopt(ALICE);
      const sent = yield* queue.put(Image, png(4));
      yield* queue.sync;
      const unsent = yield* queue.put(Image, png(5));

      yield* queue.adopt(BOB);
      expect(yield* filesUnder(prefix)).toEqual([unsent]);
      expect(yield* queue.record(sent)).toEqual(Option.none());
      expect(yield* queue.record(unsent)).toEqual(Option.none());
      expect(yield* queue.get(unsent)).toEqual(Option.none());
      // Nor does Bob's round send Alice's file.
      expect(yield* queue.sync).toEqual({ uploaded: false });
      expect(HashMap.has(yield* Ref.get(remote.objects), unsent)).toBe(false);

      yield* queue.adopt(ALICE);
      expect(yield* stateOf(queue, unsent)).toEqual(Option.some("queuedUpload"));
      yield* queue.sync;
      expect(HashMap.has(yield* Ref.get(remote.objects), unsent)).toBe(true);
    })
  );

  it.effect("a file put before its owner's replica takes over is theirs, not the last user's", () =>
    Effect.gen(function* () {
      const prefix = fresh();
      const { queue: host, remote } = yield* queueWith({ prefix });
      yield* host.adopt("alice");
      const tab = yield* Attachment.makeQueue({
        types: [Image],
        remote,
        prefix,
        identity: Effect.succeed("bob"),
      });
      const id = yield* tab.put(Image, png(4));
      expect(yield* tab.get(id)).toEqual(Option.some(png(4)));

      // Alice's host is still running: it neither sends the file nor lists it.
      yield* host.reload;
      yield* host.reconcile(HashSet.empty());
      yield* host.sync;
      expect(yield* host.records).toEqual([]);
      expect(HashMap.size(yield* Ref.get(remote.objects))).toBe(0);

      yield* host.adopt("bob");
      yield* host.sync;
      expect(yield* stateOf(host, id)).toEqual(Option.some("synced"));
      expect(yield* host.gate([mutation(1, { cover: id })])).toHaveLength(1);
    })
  );

  it.effect("a file put while the replica changes hands is sent at the next round", () =>
    Effect.gen(function* () {
      const prefix = fresh();
      const { queue: host, remote } = yield* queueWith({ prefix });
      yield* host.adopt("alice");
      // The host takes over after this `put` has begun and before it reads the stamp's successor.
      const store = yield* KeyValueStore.KeyValueStore;
      const tab = yield* Attachment.makeQueue({
        types: [Image],
        remote,
        prefix,
        identity: Effect.succeed("bob"),
      }).pipe(
        Effect.provideService(KeyValueStore.KeyValueStore, {
          ...store,
          get: (key) =>
            Effect.tap(store.get(key), () =>
              key.endsWith("/identity") ? Effect.orDie(host.adopt("bob")) : Effect.void
            ),
        })
      );
      const id = yield* tab.put(Image, png(4));
      yield* host.reload;
      yield* host.reconcile(HashSet.make(id));
      yield* host.sync;
      expect(yield* stateOf(host, id)).toEqual(Option.some("synced"));
    })
  );

  it.effect("signing in keeps the files put before it, and unstamped files are adopted", () =>
    Effect.gen(function* () {
      const { queue } = yield* queueWith();
      const early = yield* queue.put(Image, png(4));
      yield* queue.adopt(Identity.anonymous);
      yield* queue.adopt(ALICE);
      expect(yield* stateOf(queue, early)).toEqual(Option.some("queuedUpload"));
    })
  );

  it.effect("a discard deletes what was set aside for that identity alone", () =>
    Effect.gen(function* () {
      const prefix = fresh();
      const { queue } = yield* queueWith({ prefix });
      yield* queue.adopt(ALICE);
      yield* queue.put(Image, png(4));
      yield* queue.adopt(BOB);
      const bobs = yield* queue.put(Image, png(5));
      yield* queue.discard(ALICE);
      expect(yield* filesUnder(prefix)).toEqual([bobs]);
    })
  );

  it.effect("a download in flight is not stored for the next identity", () =>
    Effect.gen(function* () {
      const prefix = fresh();
      const memory = yield* Attachment.memoryRemote;
      const asked = yield* Deferred.make<void>();
      const { queue } = yield* queueWith({
        prefix,
        remote: {
          ...memory,
          download: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
        },
      });
      yield* queue.adopt(ALICE);
      const id = yield* Schema.decodeEffect(Attachment.Id)(`att:images:${crypto.randomUUID()}`);
      yield* queue.reconcile(HashSet.make(id));
      const round = yield* Effect.forkChild(queue.sync);
      yield* Deferred.await(asked);
      yield* queue.adopt(BOB);
      expect(yield* Fiber.join(round)).toEqual({ uploaded: false });
      expect(yield* filesUnder(prefix)).toEqual([]);
      expect(yield* queue.record(id)).toEqual(Option.none());
    })
  );
});

layer(KeyValueStore.layerMemory)("Attachment.round with the engine", (it) => {
  const setCover = Mutator.make(
    "post/set",
    Schema.Struct({ id: Schema.String, cover: Attachment.Ref(Image) })
  );
  const mutators = Mutator.registry([
    {
      mutator: setCover,
      local: (args, writer) => writer.put("posts", RowId.make(args.id), args),
    },
  ]);

  const harness = (remote: Attachment.RemoteBlobStore) =>
    Effect.gen(function* () {
      const pushed = yield* Ref.make<ReadonlyArray<PushRequest>>([]);
      const transport: Transport.ClientTransport = {
        ...Transport.offline,
        push: (request) =>
          Ref.update(pushed, Array.append(request)).pipe(
            Effect.as({
              lastMutationIds: {
                c: MutationId.make(
                  Array.reduce(request.mutations, 0, (total, match) =>
                    Math.max(total, match.mutationId)
                  )
                ),
              },
            })
          ),
      };
      const queue = yield* Attachment.makeQueue({
        types: [Image],
        remote,
        maxAttempts: 1,
        prefix: fresh(),
      });
      const store = yield* ClientStore.makeMemory;
      const engine = yield* ClientEngine.make({
        clientId: "c",
        clientGroupId: ClientGroupId.make("g"),
        mutators,
        pushGate: queue.gate,
      }).pipe(
        Effect.provideService(ClientStore.ClientStore, store),
        Effect.provideService(Transport.ClientTransport, transport)
      );

      const sent = Ref.get(pushed).pipe(
        Effect.map(
          Array.flatMap((result) => Array.map(result.mutations, (match) => match.mutationId))
        )
      );
      const round = Attachment.round(queue, {
        store,
        dropIfPending: engine.dropIfPending,
        push: Effect.ignore(engine.push),
      });
      return { queue, engine, store, sent, round };
    });

  it.effect("a mutation naming a file is pushed only after the file uploads", () =>
    Effect.gen(function* () {
      const remote = yield* Attachment.memoryRemote;
      const { queue, engine, sent, round } = yield* harness(remote);
      const cover = yield* queue.put(Image, png(4));
      yield* engine.mutate("post/set", { id: "p1", cover });
      yield* engine.push;
      expect(yield* sent).toEqual([]);
      yield* round;
      expect(yield* sent).toEqual([1]);
      expect(HashMap.has(yield* Ref.get(remote.objects), cover)).toBe(true);
    }).pipe(Effect.scoped)
  );

  it.effect("a permanently failed upload drops its mutation and never pushes it", () =>
    Effect.gen(function* () {
      const memory = yield* Attachment.memoryRemote;
      const remote: Attachment.RemoteBlobStore = {
        ...memory,
        upload: () =>
          Effect.fail(new Attachment.RemoteBlobError({ transient: false, message: "403" })),
      };
      const { queue, engine, store, sent, round } = yield* harness(remote);
      const cover = yield* queue.put(Image, png(4));
      yield* engine.mutate("post/set", { id: "p1", cover });
      yield* round;
      yield* engine.push;
      expect(yield* sent).toEqual([]);
      expect(yield* store.pendingMutations).toEqual([]);
      expect(yield* queue.record(cover)).toEqual(Option.none());
    }).pipe(Effect.scoped)
  );
});
