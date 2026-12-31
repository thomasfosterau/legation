/**
 * The requests the devtools tools send to a live page, and the page's
 * answers, computed from its `DevtoolsCore`. The server sends them over
 * `/control`; WebMCP answers them in the page itself.
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Collection, Mutation } from "@thomasfosterau/legation";
import type { MutationState } from "@thomasfosterau/legation/internal";
import type * as Devtools from "../Devtools.js";
import { stringify, toJson } from "./json.js";
import { maskSubset } from "./maskSubset.js";

const Phase = Schema.Literals(["pending", "acknowledged", "rejected", "dropped"]);

/** A request to a live page. */
export const Request = Schema.Union([
  Schema.TaggedStruct("Mutations", { phase: Schema.optionalKey(Phase) }),
  Schema.TaggedStruct("Reads", {}),
  Schema.TaggedStruct("Rows", {
    collection: Schema.String,
    ids: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.Finite,
  }),
  Schema.TaggedStruct("Pending", {}),
  Schema.TaggedStruct("ForcePull", {}),
  Schema.TaggedStruct("ForcePush", {}),
  Schema.TaggedStruct("SetOffline", { isOffline: Schema.Boolean }),
  Schema.TaggedStruct("Mutate", { mutator: Schema.String, args: Schema.Json }),
]);

/** The type {@link Request} decodes to. */
export type Request = typeof Request.Type;

/** The request tags that change the page: answered only when actions are on. */
const actionTags = HashSet.make<ReadonlyArray<Request["_tag"]>>(
  "ForcePull",
  "ForcePush",
  "SetOffline",
  "Mutate"
);

/** What a page needs to answer {@link Request}s. */
export interface Page {
  readonly core: Devtools.DevtoolsCore;
  /** The app's collections, to decode rows through their Schemas; `get_rows` refuses without them. */
  readonly collections: Option.Option<Collection.CollectionRegistry>;
  /** The app's mutators, to decode journaled args; mutations list without args without them. */
  readonly mutators: Option.Option<Mutation.MutatorRegistry>;
  /** Whether action requests are answered. */
  readonly actions: boolean;
}

/** What a request can fail with: a message, or a typed error carrying one. */
type Failure = string | { readonly message: string };

/** A failure's message, for the agent. */
const errorMessage = (error: Failure): string =>
  Predicate.isString(error) ? error : error.message;

const byId = Order.mapInput(Order.Number, (state: MutationState.MutationState) => state.mutationId);

const undecodable = { "~undecodable": true } as const;

/** A mutation's journaled args, decoded through its mutator's Schema, when the page has its mutators. */
const argsOf = (page: Page, state: MutationState.MutationState) =>
  Option.map(
    Option.flatMap(page.mutators, (registry) =>
      Option.fromNullishOr(registry.mutators.get(state.mutator))
    ),
    (mutator) =>
      Option.match(Schema.decodeUnknownOption(mutator.args)(state.args), {
        onNone: () => undecodable,
        onSome: toJson,
      })
  );

const mutations = (page: Page, phase: Option.Option<MutationState.MutationPhase>) =>
  Effect.map(Stream.runHead(page.core.mutationStates), (states) =>
    Option.getOrElse(states, () => HashMap.empty<number, MutationState.MutationState>()).pipe(
      HashMap.toValues,
      Array.filter((state) =>
        Option.match(phase, {
          onNone: () => true,
          onSome: (mutationPhase) => state.phase === mutationPhase,
        })
      ),
      (values) => Array.sort(values, byId),
      // `toJson` leaves out the fields that are `undefined`.
      Array.map((state) => ({
        mutationId: state.mutationId,
        mutator: state.mutator,
        phase: state.phase,
        reason: state.reason,
        journaledAt: state.journaledAt,
        settledAt: state.settledAt,
        args: Option.getOrUndefined(argsOf(page, state)),
      }))
    )
  );

const reads = (page: Page) =>
  Effect.all(
    {
      cookie: page.core.cookie,
      subscriptions: Effect.map(
        page.core.subscriptions,
        Array.map((subset) => maskSubset(page.collections, subset))
      ),
      collections: page.core.collections,
    },
    { concurrency: 1 }
  );

const rows = Effect.fnUntraced(function* (
  page: Page,
  request: Extract<Request, { readonly _tag: "Rows" }>
) {
  const collection = Option.flatMap(page.collections, (registry) =>
    Option.fromNullishOr(registry.get(request.collection))
  );
  if (Option.isNone(collection)) {
    return yield* Effect.fail(
      Option.isNone(page.collections)
        ? "Rows are shown only through their collection's Schema: give the devtools agent the app's collections (nodes.collections)."
        : `No collection named ${stringify(request.collection)}.`
    );
  }
  const decode = Schema.decodeUnknownOption(collection.value.schema);
  const stored = yield* page.core.storedRows(request.collection);

  const ids = Option.fromNullishOr(request.ids);
  const wanted = Option.match(ids, {
    onNone: () => stored,
    onSome: (only) => Array.filter(stored, (row) => only.includes(row.id)),
  });
  return {
    total: wanted.length,
    rows: Array.map(Array.take(wanted, request.limit), (row) => ({
      id: row.id,
      version: row.version,
      value: Option.match(decode(row.value), { onNone: () => undecodable, onSome: toJson }),
    })),
  };
});

const done = Effect.as({ ok: true });

const pending = (page: Page) =>
  Effect.map(mutations(page, Option.some("pending")), (states) => ({
    pending: Array.map(states, (state) => state.mutationId),
  }));

/** Answer one request from the page's core, as JSON, or fail with a message. */
export const answer = (page: Page, request: Request): Effect.Effect<Schema.Json, string> => {
  if (HashSet.has(actionTags, request._tag) && !page.actions) {
    return Effect.fail("Actions are off: start the devtools with actions: true to use them.");
  }
  const handled: Effect.Effect<unknown, Failure> = Match.valueTags(request, {
    Mutations: ({ phase }) => mutations(page, Option.fromNullishOr(phase)),
    Reads: () => reads(page),
    Rows: (rowsRequest) => rows(page, rowsRequest),
    Pending: () => pending(page),
    ForcePull: () => done(page.core.forcePull),
    ForcePush: () => done(page.core.forcePush),
    SetOffline: ({ isOffline }) =>
      page.core.offline === undefined
        ? Effect.fail("The app wired no offline control (DevtoolsOptions.offline).")
        : done(page.core.offline.setOffline(isOffline)),
    Mutate: ({ mutator, args }) => done(page.core.mutate(mutator, args)),
  });
  // Plain JSON, so it crosses `/control` and WebMCP as it is.
  return Effect.mapBoth(handled, { onFailure: errorMessage, onSuccess: toJson });
};
