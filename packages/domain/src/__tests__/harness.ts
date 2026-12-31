/**
 * An in-process world: a legation server over the reference memory backend,
 * whose handlers execute the fixtures' commands against effect-domain's
 * in-memory repositories, and clients over loopback transports that sync
 * only when a test pushes or pulls.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import {
  Authorization,
  Client,
  MemoryBackend,
  Mutation,
  Query,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import { Commands, Reads } from "@thomasfosterau/legation-domain";
import {
  AuthorsOf,
  collections,
  LongNotes,
  NotesAbout,
  People,
  PublishedWorks,
  services,
  Works,
} from "./fixtures.js";

export const works = Commands.make(Works, { collections });
export const people = Commands.make(People, { collections });

export const named = [
  Reads.named(collections, PublishedWorks),
  Reads.named(collections, LongNotes),
  Reads.named(collections, NotesAbout),
  Reads.named(collections, AuthorsOf),
];

export const makeWorld = Effect.fn("makeWorld")(function* () {
  const context = yield* Layer.build(services);
  const backend = yield* MemoryBackend.make({
    ...works.handlers(() => context),
    ...people.handlers(() => context),
  });
  const server = yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        Record.fromEntries(
          Array.map([...collections.nodes.collections.keys()], (name) => [
            name,
            Authorization.allowAll,
          ])
        ),
        { collections: collections.nodes.collections }
      ),
    },
    queries: Query.resolver(named),
  });
  const mutations = yield* Mutation.registryFrom([], works.registry, people.registry);

  const client = Effect.fnUntraced(function* (group: string) {
    const clientGroupId = Client.ClientGroupId.make(group);
    const { engine } = yield* Client.make({
      nodes: collections.nodes,
      mutations,
      clientGroupId,
      transport: yield* Transport.makeInMemory(server.handler, clientGroupId),
      queries: Query.registry(named),
      sync: false,
    });

    return engine;
  });
  return { client };
});
