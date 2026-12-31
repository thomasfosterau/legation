/**
 * A subset as an agent may see it. A filter's literals and a cursor's values are stored row values,
 * so each is shown only when its field's Schema says it is not `Redacted`.
 */
import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type { Collection, Predicate } from "@thomasfosterau/legation";
import type { Subset } from "@thomasfosterau/legation/internal";
import { redacted, stringify, toJson } from "./json.js";

/** A field's value as an agent sees it: decoded by its Schema, or masked where none vouches for it. */
type Mask = (field: string, value: Predicate.Literal) => Schema.Json;

const fieldAst = (schema: Schema.Top, field: string): Option.Option<SchemaAST.AST> =>
  SchemaAST.isObjects(schema.ast)
    ? Option.map(
        Array.findFirst(schema.ast.propertySignatures, (property) => property.name === field),
        (property) => property.type
      )
    : Option.none();

const maskFor =
  (collections: Option.Option<Collection.CollectionRegistry>, collection: string): Mask =>
  (field, value) => {
    const schema = Option.flatMap(collections, (registry) =>
      Option.flatMap(Option.fromNullishOr(registry.get(collection)), (known) =>
        fieldAst(known.schema, field)
      )
    );
    const decoded = Option.flatMap(schema, (ast) =>
      Schema.decodeOption(Schema.make<Schema.Codec<unknown, Predicate.Literal>>(ast))(value)
    );
    return Option.match(decoded, {
      onNone: () => redacted,
      onSome: (known) => (containsRedacted(toJson(known)) ? redacted : value),
    });
  };

const containsRedacted = (json: Schema.Json): boolean => stringify(json).includes('"~redacted"');

const maskWhere = (
  collections: Option.Option<Collection.CollectionRegistry>,
  collection: string,
  where: Predicate.Predicate
): Schema.Json => {
  const mask = maskFor(collections, collection);
  const inner = (predicate: Predicate.Predicate) => maskWhere(collections, collection, predicate);
  return Match.valueTags(where, {
    True: (node): Schema.Json => node,
    IsNull: (node) => toJson(node),
    InSet: (node) => node,
    Compare: (node) => ({ ...node, value: mask(node.field, node.value) }),
    In: (node) => ({ ...node, values: node.values.map((value) => mask(node.field, value)) }),
    NotIn: (node) => ({ ...node, values: node.values.map((value) => mask(node.field, value)) }),
    And: (node) => ({ ...node, predicates: node.predicates.map(inner) }),
    Or: (node) => ({ ...node, predicates: node.predicates.map(inner) }),
    Not: (node) => ({ ...node, predicate: inner(node.predicate) }),
    Exists: (node) => ({
      ...node,
      where: maskWhere(collections, node.collection, node.where),
    }),
  });
};

/** `subset` as JSON, with every literal its collection's Schema hides, or that no Schema covers, masked. */
export const maskSubset = (
  collections: Option.Option<Collection.CollectionRegistry>,
  subset: Subset.Subset
): Schema.Json => {
  const mask = maskFor(collections, subset.collection);
  const { after } = subset;
  return toJson({
    ...subset,
    where: maskWhere(collections, subset.collection, subset.where),
    after: after && {
      ...after,
      values: after.values.map((value, index) => mask(subset.orderBy[index]?.field ?? "", value)),
    },
  });
};
