/**
 * FacadeWrites
 *
 * The pieces of a façade write (ADR-0030) that do not depend on the fetch
 * handler: reading the `Prefer` header (RFC 7240), decoding a write's body
 * **structurally** into a `JsonApiBackend.Write`, and the default **intent
 * mapping** from a `Write` to the graph-derived CRUD mutation the engine
 * journals (`CrudMutation`, graph row form). `JsonApiFacade` composes them.
 *
 * Structural means exactly ADR-0030 §5's list: `data` is an object whose
 * `type` is the route's, whose `id` (when present) is the path's for a
 * `PATCH`, whose `attributes` / `relationships` are objects when present, and
 * whose relationships are `one` edges of the node with `{ type, id }` or
 * `null` linkage. Attribute values are never checked: the server rules on
 * them, and a value it refuses surfaces as a permanent rejection.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { flow } from "effect/Function";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  Collection,
  CrudMutation,
  Edge,
  Predicate as RowPredicate,
} from "@thomasfosterau/legation";
import type { Node } from "@thomasfosterau/legation";
import { InvalidWriteArgs } from "./errors.js";
import type { JsonApiBackendConfig, Write } from "./JsonApiBackend.js";

export { InvalidWriteArgs };

// ─── Prefer ──────────────────────────────────────────────────────────────────

/** The preferences a façade write reads from `Prefer` (RFC 7240 §4); others are forwarded untouched. */
export interface Preferences {
  /** `Prefer: respond-async`: journal and answer a receipt even when online. */
  readonly respondAsync: boolean;
  /** `Prefer: handling=strict`: never journal. */
  readonly strict: boolean;
  /** `Prefer: wait=N`, in seconds, when present and a non-negative integer; `None` otherwise. */
  readonly wait: Option.Option<number>;
}

/** Read the `Prefer` headers of a request (several headers and comma-separated lists alike). */
export const preferencesOf = (headers: Headers): Preferences => {
  const pairs = Array.map((headers.get("prefer") ?? "").split(","), (part) => {
    const [token = ""] = part.split(";");
    const [rawName = "", ...rest] = token.split("=");
    const value = rest
      .join("=")
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .toLowerCase();
    return [rawName.trim().toLowerCase(), value] as const;
  });
  const has = (name: string, value?: string) =>
    Array.some(
      pairs,
      ([node, innerValue]) => node === name && (value === undefined || innerValue === value)
    );
  const wait = Array.findLast(pairs, ([node, value]) => node === "wait" && /^\d+$/.test(value));
  return {
    respondAsync: has("respond-async"),
    strict: has("handling", "strict"),
    wait: Option.map(wait, ([, value]) => Number(value)),
  };
};

// ─── Decoding ────────────────────────────────────────────────────────────────

/**
 * Why a write's body cannot be journaled, as the error object an offline
 * façade answers with (ADR-0030 §3): `400 invalid_document`, `409
 * type_mismatch` / `id_mismatch`, `422 unsupported_relationship`, or the
 * `client_id_required` a `POST` without an id meets.
 */
export interface Refusal {
  readonly status: 400 | 409 | 422 | 503;
  readonly code:
    | "invalid_document"
    | "type_mismatch"
    | "id_mismatch"
    | "unsupported_relationship"
    | "client_id_required";
  readonly title: string;
  readonly detail: string;
  /** The `source.pointer` of the error object: the member the refusal is about. */
  readonly pointer: string;
}

const refuse = (refusal: Refusal): Effect.Effect<never, Refusal> => Effect.fail(refusal);

const invalid = (detail: string, pointer: string): Effect.Effect<never, Refusal> =>
  refuse({ status: 400, code: "invalid_document", title: "Invalid document", detail, pointer });

// `P.isObject` already excludes arrays; the guard narrows `Json` to its object member.
const isRecord = (value: Schema.Json): value is Schema.JsonObject => Predicate.isObject(value);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/** What a write route matched: its operation, the route's type, and the path's id for `PATCH` / `DELETE`. */
export type Target =
  | { readonly operation: "create"; readonly type: string }
  | { readonly operation: "update" | "delete"; readonly type: string; readonly id: string };

/** An edge whose references a node's own rows hold, so a write of the row can set them. */
type HeldEdge = Edge.One | Edge.OneOf | Edge.Links;

const isHeld = (edge?: Edge.Edge): edge is HeldEdge =>
  edge !== undefined && Array.isReadonlyArrayNonEmpty(Edge.fieldsOf(edge));

/** A linkage value as a write is flattened: a `one` edge's bare id, any other edge's `{ type, id }`s. */
type Linkage = string | Collection.Link | ReadonlyArray<Collection.Link>;

/** One resource identifier of a type the edge reaches, or `None`. */
const linkOf = (edge: HeldEdge, value: Schema.Json): Option.Option<Collection.Link> => {
  if (!isRecord(value)) return Option.none();
  const { id, type } = value;
  return Predicate.isString(id) && Predicate.isString(type) && Edge.targetsOf(edge).includes(type)
    ? Option.some({ type, id })
    : Option.none();
};

const typesOf = (edge: HeldEdge): string =>
  Edge.targetsOf(edge)
    .map((type) => `"${type}"`)
    .join(" or ");

/** The linkage of one relationship: what its edge holds, `None` for `data: null`, or a refusal. */
const linkageOf = (
  name: string,
  member: Schema.Json,
  node: Node.AnyNode
): Effect.Effect<Option.Option<Linkage>, Refusal> => {
  const pointer = `/data/relationships/${name}`;
  const edge = node.edges[name];
  if (!isHeld(edge)) {
    return refuse({
      status: 422,
      code: "unsupported_relationship",
      title: "Unsupported relationship",
      detail:
        edge === undefined
          ? `"${name}" is not a relationship of ${node.type}`
          : `"${name}" is a to-many relationship; its linkage lives on the related resources, not on ${node.type}`,
      pointer,
    });
  }
  if (!isRecord(member) || !("data" in member)) {
    return invalid(`relationship "${name}" must be an object with a "data" member`, pointer);
  }
  const data = member["data"];
  if (Predicate.isTagged(edge, "links")) {
    const links = globalThis.Array.isArray(data)
      ? Option.all(Array.map(data, (link: Schema.Json) => linkOf(edge, link)))
      : Option.none();
    return Option.isSome(links)
      ? Effect.succeedSome(links.value)
      : invalid(
          `relationship "${name}" must be a list of ${typesOf(edge)} links, each a type and id`,
          `${pointer}/data`
        );
  }
  if (data === null) return Effect.succeedNone;
  return Option.match(linkOf(edge, data ?? null), {
    onNone: () =>
      invalid(
        `relationship "${name}" must link one ${typesOf(edge)} by type and id, or be null`,
        `${pointer}/data`
      ),
    onSome: (link) => Effect.succeedSome(Predicate.isTagged(edge, "one") ? link.id : link),
  });
};

/** The body's `data` member as an object, or the refusal for a body that has none. */
const dataOf = Effect.fnUntraced(function* <E>(
  body: Effect.Effect<string, E>
): Effect.fn.Return<Schema.JsonObject, Refusal> {
  const text = yield* body.pipe(
    Effect.catch(() => invalid("the request body could not be read", ""))
  );
  const document = yield* decodeJson(text).pipe(
    Effect.catch(() => invalid("the request body is not JSON", ""))
  );
  if (!isRecord(document) || !("data" in document)) {
    return yield* invalid('a write document needs a "data" member', "");
  }

  const data = document["data"];
  return isRecord(data) ? data : yield* invalid('"data" must be a resource object', "/data");
});

const clientIdRequired: Refusal = {
  status: 503,
  code: "client_id_required",
  title: "Client id required",
  detail: "A create the façade journals offline needs a client-generated id in data.id.",
  pointer: "/data/id",
};

/** The resource id a create or an update addresses, checked against the route's type and path. */
const idOf = (
  target: Exclude<Target, { readonly operation: "delete" }>,
  data: Schema.JsonObject
): Effect.Effect<Collection.RowId, Refusal> => {
  if (data["type"] !== target.type) {
    return refuse({
      status: 409,
      code: "type_mismatch",
      title: "Type mismatch",
      detail: `this endpoint writes "${target.type}" resources`,
      pointer: "/data/type",
    });
  }
  const id = data["id"];
  if (id !== undefined && !Predicate.isString(id)) {
    return invalid('"data.id" must be a string', "/data/id");
  }
  if (target.operation === "create") {
    return id === undefined || id === ""
      ? refuse(clientIdRequired)
      : Effect.succeed(Collection.RowId.make(id));
  }
  if (id === undefined) return invalid("an update's data needs the id the path names", "/data/id");
  return id === target.id
    ? Effect.succeed(Collection.RowId.make(id))
    : refuse({
        status: 409,
        code: "id_mismatch",
        title: "Id mismatch",
        detail: `"data.id" must be the id the path names ("${target.id}")`,
        pointer: "/data/id",
      });
};

/** An optional object member of `data` (`attributes`, `relationships`): `{}` when absent. */
const memberOf = (
  data: Schema.JsonObject,
  name: "attributes" | "relationships"
): Effect.Effect<Schema.JsonObject, Refusal> => {
  const member = data[name] ?? {};
  return isRecord(member)
    ? Effect.succeed(member)
    : invalid(`"data.${name}" must be an object`, `/data/${name}`);
};

/**
 * Decode a write's body structurally into a `Write` whose `relationships`
 * are flattened by relationship name: a `one` edge's id, a `oneOf` edge's
 * `{ type, id }` (`null` clears either), a `links` edge's list of them.
 * A `DELETE` reads no body. Fails with the {@link Refusal} the offline façade
 * answers with; a create without a client id is refused only once the rest
 * of its body has passed.
 */
export const decodeWrite = (
  node: Node.AnyNode,
  target: Target,
  body: Effect.Effect<string, unknown>
): Effect.Effect<Write, Refusal> => {
  if (target.operation === "delete") {
    return Effect.succeed({
      operation: "delete",
      type: target.type,
      id: Collection.RowId.make(target.id),
    });
  }
  return Effect.gen(function* () {
    const data = yield* dataOf(body);
    // A missing client id is refused last, after the body's other faults (ADR-0030 §3).
    const checked = yield* Effect.result(idOf(target, data));
    if (Result.isFailure(checked) && checked.failure.code !== "client_id_required") {
      return yield* refuse(checked.failure);
    }
    const attributes = yield* memberOf(data, "attributes");
    const relationships = yield* memberOf(data, "relationships");
    const linkage = yield* Effect.forEach(
      Record.toEntries(relationships),
      ([name, member]) =>
        // A cleared to-one stays `null` in the flattened write, as on the wire: the
        // value becomes the `via` key's own value in the journaled args.
        Effect.map(
          linkageOf(name, member, node),
          (related) => [name, Option.getOrNull(related)] as const
        ),
      { concurrency: 1 }
    );

    return {
      operation: target.operation,
      type: target.type,
      id: yield* Result.match(checked, { onFailure: refuse, onSuccess: Effect.succeed }),
      attributes,
      relationships: Record.fromEntries(linkage),
    };
  });
};

// ─── The intent mapping ──────────────────────────────────────────────────────

/** The mutation a write is journaled as: a registered mutator name and its encoded args. */
export interface Intent {
  readonly mutator: string;
  readonly args: unknown;
}

/**
 * The intent mapping (ADR-0030 §5): a decoded `Write` to the mutation the
 * engine journals, or `None` when the write is not interceptable.
 * `relationships` arrive flattened by {@link decodeWrite}: relationship name
 * to related id, `{ type, id }` for an edge that may reach several types (or
 * `null`), or the list of them a `links` edge holds.
 */
export type IntentOf = (write: Write) => Option.Option<Intent>;

/** A flattened linkage as the row fields that hold it. */
const heldFieldsOf = (
  edge: HeldEdge,
  related: NonNullable<Write["relationships"]>[string]
): ReadonlyArray<readonly [string, unknown]> => {
  if (!Predicate.isTagged(edge, "oneOf")) return [[edge.via, related]];
  return [
    [edge.via, RowPredicate.fieldValue(related, "id") ?? null],
    [edge.type, RowPredicate.fieldValue(related, "type") ?? null],
  ];
};

/**
 * The default intent mapping: the graph-derived CRUD mutations
 * (`CrudMutation`), args in the graph row form — the attributes plus, per
 * edge the payload links, the fields the row holds it in.
 */
export const graphIntentOf =
  (nodes: Node.NodeRegistry): IntentOf =>
  (write) => {
    const node = nodes.nodes.get(write.type);
    if (node === undefined) return Option.none();
    const mutator = CrudMutation.name(write.type, write.operation);
    if (write.operation === "delete") {
      return Option.some({ mutator, args: { type: write.type, id: write.id } });
    }
    const linked = Array.map(Record.toEntries(write.relationships ?? {}), ([name, related]) => {
      const edge = node.edges[name];
      return isHeld(edge) ? Option.some(heldFieldsOf(edge, related)) : Option.none();
    });
    return Option.map(Option.map(Option.all(linked), Array.flatten), (vias) => ({
      mutator,
      args: {
        type: write.type,
        id: write.id,
        attributes: { ...write.attributes, ...Record.fromEntries(vias) },
      },
    }));
  };

// ─── The inverse mapping ─────────────────────────────────────────────────────

/** Decode a derived mutation's args, refusing a shape that is not its own. */
const decodeArgs = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, mutator: string) =>
  flow(
    Schema.decodeUnknownResult(schema),
    Result.mapError(
      (cause) =>
        new InvalidWriteArgs({
          message: `"${mutator}" args do not decode: ${cause.message}`,
          cause,
        })
    )
  );

/** The linkage a write's row fields hold for an edge, as a relationship's `data`. */
const heldLinkageOf = (edge: HeldEdge, attributes: CrudMutation.WriteArgs["attributes"]) => {
  const held = attributes[edge.via];
  if (Predicate.isTagged(edge, "links")) return globalThis.Array.isArray(held) ? held : [];
  if (!Predicate.isString(held)) return null;
  return { type: Predicate.isTagged(edge, "one") ? edge.target : attributes[edge.type], id: held };
};

/**
 * One graph-row write as a `JsonApiBackend` write: the fields an edge holds its
 * references in move out of the attributes into `relationships[edge].data`
 * (`null` linkage when a key is `null`). A key the args do not carry leaves the relationship
 * out, as a payload that did not link it.
 */
const writeOf = (
  node: Node.AnyNode,
  operation: "create" | "update",
  args: CrudMutation.WriteArgs
): Write => {
  const held = Record.toEntries(node.edges).flatMap(([name, edge]) =>
    isHeld(edge) ? [[name, edge] as const] : []
  );
  const vias = HashSet.fromIterable(held.flatMap(([, edge]) => Edge.fieldsOf(edge)));
  const relationships = Record.fromEntries(
    held.flatMap(([name, edge]) =>
      Object.hasOwn(args.attributes, edge.via)
        ? [[name, { data: heldLinkageOf(edge, args.attributes) }] as const]
        : []
    )
  );
  return {
    operation,
    // The node's own type, never the args': the mutation's name is what the
    // server authorised, so the write goes to that type's endpoint only.
    type: node.type,
    id: args.id,
    attributes: Record.filter(args.attributes, (_, field) => !HashSet.has(vias, field)),
    relationships,
  };
};

/**
 * Refuse args whose `type` is not the mutation's own: a `notes/create`
 * naming `secrets` would otherwise write a type the mutation's name, which the
 * server authorised, never covered. `JsonApiBackend` reports the refusal as
 * invalid args, as it does args that do not decode.
 */
const sameType =
  (type: string, mutator: string) =>
  <A extends { readonly type: string }>(args: A): Result.Result<A, InvalidWriteArgs> =>
    args.type === type
      ? Result.succeed(args)
      : Result.fail(
          new InvalidWriteArgs({
            message: `"${mutator}" writes "${type}", but its args name "${args.type}"`,
          })
        );

/**
 * The inverse of {@link graphIntentOf} (ADR-0030 §5): for every graph-derived
 * CRUD mutation (`CrudMutation`, filtered by `options.writes` as the registry
 * is), how its args replay as one JSON:API write. Pass it as a
 * `JsonApiBackend`'s `writes`, so a node-graph app's journaled `{type}/create`,
 * `{type}/update` and `{type}/delete` reach the server as `POST`, `PATCH` and
 * `DELETE` (or atomic operations), with each `one` edge's `via` key rebuilt as
 * the relationship's linkage. The write's `type` is always the mutation's own:
 * args naming another type are an {@link InvalidWriteArgs} failure.
 */
export const writesOf = (
  nodes: Node.NodeRegistry,
  options?: CrudMutation.Options
): NonNullable<JsonApiBackendConfig["writes"]> =>
  new Map(
    CrudMutation.entries(nodes, options).flatMap((entry) => {
      const node = nodes.nodes.get(entry.type);
      if (node === undefined) return [];
      const name = entry.mutator.name;
      const operation = entry.operation;
      const ownType = sameType(entry.type, name);
      if (operation === "delete") {
        return [
          [
            name,
            flow(
              decodeArgs(CrudMutation.DeleteArgs, name),
              Result.flatMap(ownType),
              Result.map((decoded): Write => ({ operation, type: entry.type, id: decoded.id }))
            ),
          ] as const,
        ];
      }
      return [
        [
          name,
          flow(
            decodeArgs(CrudMutation.WriteArgs, name),
            Result.flatMap(ownType),
            Result.map((decoded) => writeOf(node, operation, decoded))
          ),
        ] as const,
      ];
    })
  );
