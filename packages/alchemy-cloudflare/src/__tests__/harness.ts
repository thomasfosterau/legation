/**
 * Test harness: Alchemy's Durable Object services stubbed at the service seam.
 *
 * Nothing here runs workerd. The Durable Object state and storage are the
 * provider's own adapters (`Workers.fromDurableObjectState`) over in-memory
 * fakes of the raw workerd objects, so the code under test calls exactly the
 * Effect-native services it calls on Cloudflare. A namespace is a map of
 * instances whose RPC methods run in-process, with each call given the
 * instance's services as Alchemy's Durable Object bridge gives them.
 */

import type * as cf from "@cloudflare/workers-types";
import * as Workers from "@alchemy.run/cloudflare/Workers";
import type { HttpEffect } from "alchemy/Http";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Scope from "effect/Scope";
import { TestFailure } from "./test-failure.js";

/**
 * A partial fake of `T`: any subset of `T`'s members, each method with a
 * simplified signature. The member names are checked against `T`, so a fake
 * can't stub a member the binding doesn't have.
 */
export type Fake<T> = {
  readonly [K in keyof T]?: T[K] extends (...args: never) => void
    ? (...args: never) => void
    : unknown;
};

/**
 * Type a partial fake as the binding it stands in for. A fake implements only
 * the members the code under test calls; the provider and workerd types carry
 * many more, so no fake satisfies them structurally.
 */
export const fakeBinding = <T>(fake: Fake<T>): T =>
  // SAFETY: a test fake stands in for a third-party binding; the code under
  // test calls only the members it stubs, whose names `Fake<T>` checks.
  fake as T;

/** Alchemy's runtime context, as a Durable Object event carries it. */
export const runtimeContext: RuntimeContext["Service"] = {
  Type: "Test",
  id: "test",
  env: {},
  get: () => Effect.undefined,
  set: (id) => Effect.succeed(id),
};

/** The raw workerd storage, over a map. */
export const makeRawStorage = (): cf.DurableObjectStorage => {
  const data = MutableHashMap.empty<string, unknown>();
  // The one alarm a Durable Object can hold, as an epoch-millisecond time.
  let alarm: number | null = null;
  const remove = (key: string): boolean => {
    const had = MutableHashMap.has(data, key);
    MutableHashMap.remove(data, key);
    return had;
  };
  return fakeBinding<cf.DurableObjectStorage>({
    get: async (key: string) => Option.getOrUndefined(MutableHashMap.get(data, key)),
    put: async (key: string, value: unknown) => void MutableHashMap.set(data, key, value),
    delete: async (keys: string | ReadonlyArray<string>) =>
      Predicate.isString(keys) ? remove(keys) : keys.filter(remove).length,
    list: async (options?: { prefix?: string }) => {
      const out = new Map<string, unknown>();
      Array.forEach(data, ([key, value]) => {
        if (options?.prefix === undefined || key.startsWith(options.prefix)) out.set(key, value);
      });
      return out;
    },
    getAlarm: async () => alarm,
    setAlarm: async (time: number | Date) => {
      alarm = Predicate.isNumber(time) ? time : time.getTime();
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  });
};

/** Alchemy's storage service over {@link makeRawStorage}. */
export const makeStorage = (): Workers.DurableObjectStorage =>
  Workers.fromDurableObjectStorage(makeRawStorage());

/** A raw socket that records the frames it was sent, and the closes when it records them. */
export interface FakeSocket {
  readonly sent: Array<string>;
  /** The hibernation tags it was accepted with (`state.getTags`). */
  readonly tags?: ReadonlyArray<string>;
  send: (data: string) => void;
  readonly closes?: Array<{ readonly code: number; readonly reason: string }>;
  close?: (code: number, reason: string) => void;
}

export const makeSocket = (): FakeSocket => ({
  sent: [],
  send(data) {
    this.sent.push(data);
  },
  closes: [],
  close(code, reason) {
    this.closes?.push({ code, reason });
  },
});

/** A raw workerd state named `name`, with its accepted sockets. */
export const makeRawState = (name: string) => {
  const sockets: Array<FakeSocket> = [];
  const autoResponses: Array<cf.WebSocketRequestResponsePair> = [];
  const state = fakeBinding<cf.DurableObjectState>({
    id: { name, toString: () => name },
    storage: makeRawStorage(),
    acceptWebSocket: (socket: FakeSocket) => sockets.push(socket),
    getWebSockets: (tag?: string) =>
      tag === undefined ? sockets : sockets.filter((socket) => socket.tags?.includes(tag)),
    getTags: (socket: FakeSocket) => [...(socket.tags ?? [])],
    setWebSocketAutoResponse: (pair: cf.WebSocketRequestResponsePair) => autoResponses.push(pair),
    waitUntil: () => undefined,
  });
  return { state, sockets, autoResponses };
};

/** A raw workerd state and its sockets, which a re-construction can take over. */
export type RawState = ReturnType<typeof makeRawState>;

/** A Durable Object implementation, as `SomeClass.make(...)` takes it (its init needs only the object's own services). */
export type Implementation<Surface> = Effect.Effect<
  Effect.Effect<Surface, never, Workers.DurableObjectState | RuntimeContext>,
  never,
  Workers.DurableObjectState | Workers.DurableObjectScope
>;

/** One constructed instance and the services its calls run with. */
export interface Instance<Surface> {
  readonly object: Surface;
  readonly sockets: Array<FakeSocket>;
  /** The raw state it was built over: pass it to {@link construct} to rebuild the object over the same storage and sockets. */
  readonly raw: RawState;
  /** Each WebSocket auto-response pair the instance registered, in order. */
  readonly autoResponses: Array<cf.WebSocketRequestResponsePair>;
  /** Run one of the instance's effects as the bridge runs a call: with its state and context. */
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, Workers.DurableObjectState | RuntimeContext | Scope.Scope>
  ) => Effect.Effect<A, E>;
}

/**
 * Construct an instance the way Alchemy's bridge does: the init phase with the
 * object's state and `DurableObjectScope` (its own namespace, `self`), then
 * the per-instance phase with its state and runtime context.
 */
export const construct = <Surface>(
  name: string,
  implementation: Implementation<Surface>,
  self: Workers.DurableObject,
  raw: RawState = makeRawState(name)
): Effect.Effect<Instance<Surface>> =>
  Effect.gen(function* () {
    const state = Workers.fromDurableObjectState(raw.state);
    const run = <A, E>(
      effect: Effect.Effect<A, E, Workers.DurableObjectState | RuntimeContext | Scope.Scope>
    ): Effect.Effect<A, E> =>
      Effect.scoped(
        effect.pipe(
          Effect.provideService(Workers.DurableObjectState, state),
          Effect.provideService(RuntimeContext, runtimeContext)
        )
      );
    const inner = yield* implementation.pipe(
      Effect.provideService(Workers.DurableObjectState, state),
      Effect.provideService(Workers.DurableObjectScope, fakeBinding<Workers.DurableObject>(self))
    );
    const object = yield* run(inner);

    return { object, sockets: raw.sockets, raw, autoResponses: raw.autoResponses, run };
  });

/** An RPC method of a Durable Object's surface, as the bridge calls it. */
type RpcMethod = (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown, never, RuntimeContext>;

/** A Durable Object's surface, read as its members by name: its `fetch` handler and its RPC methods. */
type Members = Readonly<Record<string | symbol, Handler | RpcMethod>>;

/**
 * An in-memory namespace over `instances`. `getByName` returns a stub whose
 * methods call the instance's, as Alchemy's RPC stub does, and whose `fetch`
 * runs the instance's `fetch` handler on the request.
 */
export const makeNamespace = <Surface extends object>(
  lookup: (name: string) => Effect.Effect<Instance<Surface>>
): Workers.DurableObject<Surface> => {
  // SAFETY: a surface is an object of named members (the bridge reads them by name too).
  const membersOf = (instance: Instance<Surface>): Members => instance.object as Members;
  return fakeBinding<Workers.DurableObject<Surface>>({
    getByName: (name: string) =>
      new Proxy(
        {},
        {
          get: (_, method) =>
            method === "fetch"
              ? (request: HttpServerRequest.HttpServerRequest) =>
                  Effect.flatMap(lookup(name), (instance) => {
                    const handler = membersOf(instance)["fetch"];
                    return Effect.isEffect(handler)
                      ? instance.run(
                          handler.pipe(
                            Effect.provideService(HttpServerRequest.HttpServerRequest, request),
                            Effect.orDie
                          )
                        )
                      : Effect.die(new TestFailure({ message: "`fetch` is not an HTTP handler" }));
                  })
              : (...args: ReadonlyArray<unknown>) =>
                  Effect.flatMap(lookup(name), (instance) => {
                    const rpc = membersOf(instance)[method];
                    return Predicate.isFunction(rpc)
                      ? instance.run<unknown, never>(rpc(...args))
                      : Effect.die(
                          new TestFailure({ message: `${String(method)} is not an RPC method` })
                        );
                  }),
        }
      ),
  });
};

/** A Durable Object's HTTP handler, as the bridge runs it. */
type Handler = HttpEffect<Workers.DurableObjectState | RuntimeContext>;

/** Run a Durable Object `fetch` handler on a web request and answer a web response. */
export const fetchOf =
  (instance: Instance<{ readonly fetch: Handler }>) =>
  (request: Request): Effect.Effect<Response> =>
    instance
      .run(
        instance.object.fetch.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request)
          ),
          Effect.orDie
        )
      )
      .pipe(Effect.map((response) => HttpServerResponse.toWeb(response)));
