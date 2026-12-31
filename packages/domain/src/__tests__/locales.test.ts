/**
 * Integration: an instance's every locale reaches its rows, so a client that
 * has pulled a row switches language from its replica alone, and decides a
 * translation offline against the locales it holds.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Aggregate,
  Decision,
  FieldRole,
  Locale,
  Ontology,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import {
  Authorization,
  Client,
  MemoryBackend,
  Mutation,
  Server,
  Transport,
} from "@thomasfosterau/legation";
import { Subset } from "@thomasfosterau/legation/internal";
import { Collections, Commands } from "@thomasfosterau/legation-domain";

const Guide = Type.make("Guide", {
  fields: {
    title: FieldRole.translatable(Schema.String),
    summary: FieldRole.translatable(Schema.String),
    slug: Schema.String,
  },
});
const ontology = Ontology.make([Guide]);
const collections = Collections.make(ontology);
const partition = Aggregate.partition(ontology, { roots: [Guide] });

class Open extends Schema.TaggedClass<Open, { readonly brand: unique symbol }>()("Open", {
  locale: Locale.Tag,
  title: Schema.String,
  summary: Schema.String,
  slug: Schema.String,
}) {}
class Translate extends Schema.TaggedClass<Translate, { readonly brand: unique symbol }>()(
  "Translate",
  { locale: Locale.Tag, from: Locale.Tag, title: Schema.String }
) {}

const Guides = Aggregate.forRoot(Guide, { partition, id: Schema.String, events: [] })
  .creates(Open, ({ locale, slug, summary, title }) =>
    Effect.map(Locale.patch(Guide, Type.of(Guide, { title, summary, slug }), locale, {}), (state) =>
      Decision.accept(state, [])
    )
  )
  .handles(Translate, (guide, { from, locale, title }) =>
    Effect.map(Locale.patch(Guide, guide, locale, { title }, { from, method: "human" }), (state) =>
      Decision.accept(state, [])
    )
  );

const guides = Commands.make(Guides, { collections });
const en = Locale.Tag.make("en");
const fr = Locale.Tag.make("fr");
const issued = (mutation: { readonly name: string; readonly args: unknown }) =>
  [mutation.name, mutation.args] as const;

const makeWorld = Effect.fn("makeWorld")(function* () {
  const context = yield* Layer.build(
    Testing.repository(Guides).pipe(Layer.provideMerge(Testing.layer))
  );
  const backend = yield* MemoryBackend.make(guides.handlers(() => context));
  const server = yield* Server.make({
    backend,
    auth: {
      policy: Authorization.policy(
        { Guide: Authorization.allowAll },
        { collections: collections.nodes.collections }
      ),
    },
  });
  const mutations = yield* Mutation.registryFrom([], guides.registry);

  return Effect.fnUntraced(function* (group: string) {
    const clientGroupId = Client.ClientGroupId.make(group);
    const { engine } = yield* Client.make({
      nodes: collections.nodes,
      mutations,
      clientGroupId,
      transport: yield* Transport.makeInMemory(server.handler, clientGroupId),
      sync: false,
    });
    yield* engine.subscribe(Subset.make({ collection: "Guide" }));

    return engine;
  });
});

describe("locale facets in the replica", () => {
  it.effect("round-trips every locale through a row", () =>
    Effect.gen(function* () {
      const written = yield* Locale.patch(
        Guide,
        Type.of(Guide, { title: "Tea", summary: "Brewing", slug: "tea" }),
        en,
        {}
      );
      const instance = yield* Locale.patch(
        Guide,
        written,
        fr,
        { title: "Thé" },
        { from: en, method: "machine" }
      );
      const [row] = yield* collections.rowsOf("g-1", instance);
      const back = yield* collections.instanceOf(row?.value);

      expect(Option.map(back, Locale.locales)).toEqual(Option.some(["en", "fr"]));
      expect(Option.map(back, (guide) => Locale.resolve(guide, ["fr"]).fields)).toEqual(
        Option.some({ title: "Thé", summary: "Brewing", slug: "tea" })
      );
    })
  );

  it.effect("serves another locale offline, without a fetch", () =>
    Effect.gen(function* () {
      const client = yield* makeWorld();
      const author = yield* client("author");
      yield* author.mutate(
        ...issued(
          guides.issue(
            "g-1",
            new Open({ locale: en, title: "Tea", summary: "Brewing", slug: "tea" })
          )
        )
      );
      yield* author.mutate(
        ...issued(guides.issue("g-1", new Translate({ locale: fr, from: en, title: "Thé" })))
      );
      yield* author.push;

      const reader = yield* client("reader");
      yield* reader.pull;
      const [row] = yield* reader.query(Subset.make({ collection: "Guide" }));
      const value = row?.value;

      // No pull between the two: both locales come from the replica row.
      expect(collections.resolve(value, ["fr-CA", "en"])).toMatchObject({
        locale: Option.some("fr"),
        value: { title: "Thé", summary: "Brewing", slug: "tea" },
      });
      expect(collections.resolve(value, ["en"])).toMatchObject({
        locale: Option.some("en"),
        value: { title: "Tea" },
      });
      expect(collections.resolve(value, ["de"]).locale).toEqual(Option.some("en"));
    }).pipe(Effect.scoped)
  );

  it.effect("decides a translation offline against the locales the replica holds", () =>
    Effect.gen(function* () {
      const client = yield* makeWorld();
      const author = yield* client("author");
      yield* author.mutate(
        ...issued(
          guides.issue(
            "g-1",
            new Open({ locale: en, title: "Tea", summary: "Brewing", slug: "tea" })
          )
        )
      );
      yield* author.push;

      const translator = yield* client("translator");
      yield* translator.pull;
      yield* translator.mutate(
        ...issued(guides.issue("g-1", new Translate({ locale: fr, from: en, title: "Thé" })))
      );
      const [row] = yield* translator.query(Subset.make({ collection: "Guide" }));
      expect(collections.resolve(row?.value, ["fr"]).value).toMatchObject({ title: "Thé" });
    }).pipe(Effect.scoped)
  );

  it("serves a row without locales as it is", () => {
    expect(collections.resolve({ id: "g-1", title: "Tea" }, ["fr"])).toEqual({
      locale: Option.none(),
      value: { id: "g-1", title: "Tea" },
    });
  });
});
