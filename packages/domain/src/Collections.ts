/**
 * Collections
 *
 * One legation collection per type of an effect-domain ontology, holding the
 * type's extent: a row for every instance whose instance type is the type or
 * one of its subtypes (ADR-0004's "a type's collection is its extent"). A row
 * is the instance's encoded id, its instance type's name and the type's
 * exposed fields, each in its JSON form, with an `Option` as a nullable value
 * so a predicate tests it as SQL tests a nullable column. A sensitive field
 * never reaches a row (`FIELD-003`). An instance is stored once per type in
 * its instance type's ancestry: its own type's row carries every exposed
 * field, each supertype's only that supertype's.
 */

import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { FilterPolicy, Node } from "@thomasfosterau/legation";
import {
  FieldRole,
  OpenStatement,
  type Ontology,
  type Relationship,
  type Type,
} from "@thomasfosterau/effect-domain";
import * as JsonCodec from "./internal/JsonCodec.js";

/** What the collections read of an ontology: an `Ontology.Ontology` is one. */
export interface OntologyView {
  readonly types: ReadonlyArray<Type.Any>;
  get(name: string): Option.Option<Type.Any>;
  relationships(type: Type.Any): ReadonlyArray<Relationship.Relationship>;
  inverses(type: Type.Any): ReadonlyArray<Relationship.Inverse>;
}

/** The JSON codec of one field of a row: its decoded value to its JSON form. */
export type FieldSchema = JsonCodec.Json;

/** The JSON codec of one row of a type's collection. */
export type RowSchema = Schema.Codec<
  R.ReadonlyRecord<string, unknown>,
  R.ReadonlyRecord<string, unknown>
>;

/** One row an instance is stored as: its collection, its id and its encoded value. */
export interface Row {
  readonly collection: string;
  readonly id: string;
  readonly value: R.ReadonlyRecord<string, unknown>;
}

/** The collections of an ontology, as {@link make} derives them. */
export interface Collections {
  /** The ontology the collections are derived from. */
  readonly ontology: OntologyView;
  /** One node per type, named after it; pass it to `Client.make` and `Authorization.policy`. */
  readonly nodes: Node.NodeRegistry;
  /** The collection a type's extent is held in: the type's name. */
  readonly collectionOf: (type: Type.Any) => string;
  /** The JSON codec of a row of `type`'s collection. */
  readonly rowSchema: (type: Type.Any) => RowSchema;
  /** The JSON codec of one field of a row of `type`'s collection, `none` for a field it does not hold. */
  readonly fieldSchema: (type: Type.Any, field: string) => Option.Option<FieldSchema>;
  /**
   * The rows an instance is stored as, one in the collection of each type in
   * its instance type's ancestry. Dies when the instance's type is not in
   * the ontology or a field does not encode, both defects of the caller.
   */
  readonly rowsOf: (
    id: string,
    instance: Type.Instance<Type.Any>
  ) => Effect.Effect<ReadonlyArray<Row>>;
  /**
   * The instance a row of its own instance type's collection holds, `none`
   * for a row of a supertype's collection or one that does not decode. Its
   * open statements are empty, and a sensitive field is absent: neither is
   * in a row.
   */
  readonly instanceOf: (row: unknown) => Effect.Effect<Option.Option<Type.Instance<Type.Any>>>;
}

/** The `Option` declaration's type id, as `Schema.Option` annotates it. */
const optionRepresentation = "effect/schema/Option";

/** The value schema of an `Option` field, `none` for any other. */
const optionValue = (schema: Schema.Top): Option.Option<Schema.Top> => {
  const ast = schema.ast;
  return SchemaAST.isDeclaration(ast) &&
    ast.annotations?.["representation"] !== undefined &&
    P.hasProperty(ast.annotations["representation"], "id") &&
    ast.annotations["representation"].id === optionRepresentation
    ? Option.fromUndefinedOr(Arr.head(ast.typeParameters).pipe(Option.getOrUndefined)).pipe(
        Option.map((inner) => Schema.make(inner))
      )
    : Option.none();
};

/**
 * The JSON form of one field: an `Option` as its value or `null`, anything
 * else as `Schema.toCodecJson` encodes it.
 */
const jsonField = (schema: Schema.Top): FieldSchema =>
  Option.match(optionValue(schema), {
    onNone: () => JsonCodec.json(schema),
    onSome: JsonCodec.nullable,
  });

/** The fields a row of `type`'s collection holds beside its id. */
const rowFields = (type: Type.Any): R.ReadonlyRecord<string, FieldSchema> => {
  const exposed: Schema.Struct.Fields = FieldRole.exposedFields(type);
  return {
    type: Schema.String,
    ...R.map(exposed, (field) => jsonField(Schema.make(field.ast))),
  };
};

/**
 * Every row field a predicate can compare, with its literal kind: the
 * kind `FilterPolicy` derives from the encoded schema, where it can.
 */
const filterable = (
  fields: R.ReadonlyRecord<string, FieldSchema>
): Readonly<Record<string, FilterPolicy.FilterableInput>> =>
  R.fromEntries(
    Arr.map(
      Arr.filter(R.toEntries(fields), ([, schema]) => FilterPolicy.kindOf(schema) !== undefined),
      ([field]) => [field, FilterPolicy.operators] as const
    )
  );

/**
 * Derive one collection per type of `ontology`. Each node is named after its
 * type, keyed by the instance's encoded id, and declares every field with a
 * derivable literal kind filterable with every operator and sortable.
 *
 * @example
 * ```ts
 * import { Ontology, Type } from "@thomasfosterau/effect-domain";
 * import { Collections } from "@thomasfosterau/legation-domain";
 * import * as Schema from "effect/Schema";
 *
 * const Work = Type.make("Work", { fields: { title: Schema.String } });
 * const Note = Type.make("Note", { supertypes: [Work], fields: { body: Schema.String } });
 * const collections = Collections.make(Ontology.make([Work, Note]));
 * console.log([...collections.nodes.collections.keys()]);
 * // → [ 'Work', 'Note' ]
 * ```
 */
export const make = <Types extends Type.Any>(ontology: Ontology.Ontology<Types>): Collections => {
  const view: OntologyView = ontology;
  const fieldsOf: R.ReadonlyRecord<string, R.ReadonlyRecord<string, FieldSchema>> = R.fromEntries(
    Arr.map(view.types, (type) => [type.name, rowFields(type)] as const)
  );
  const schemas = R.map(fieldsOf, (fields) => JsonCodec.record({ id: Schema.String, ...fields }));
  const registry = Node.registry(
    Arr.map(view.types, (type) => {
      const fields = fieldsOf[type.name] ?? {};
      const kinds = filterable(fields);
      return Node.make(type.name, {
        attributes: fields,
        filterable: kinds,
        sortable: R.keys(kinds),
      });
    })
  );
  // Every type the collections are asked about is one of the ontology's.
  const rowSchema = (type: Type.Any): RowSchema =>
    schemas[type.name] ?? JsonCodec.record({ id: Schema.String });
  const ancestry = (instanceType: string) =>
    Option.match(view.get(instanceType), {
      onNone: () => [],
      onSome: (type) =>
        Arr.filter(view.types, (candidate) => Arr.contains(type.ancestors, candidate.name)),
    });
  const rowsOf = (id: string, instance: Type.Instance<Type.Any>) =>
    Effect.forEach(
      ancestry(instance.type),
      (type) =>
        Schema.encodeEffect(rowSchema(type))({
          id,
          ...R.filter(instance.fields, (_, name) => R.has(fieldsOf[type.name] ?? {}, name)),
          type: instance.type,
        }).pipe(Effect.map((value): Row => ({ collection: type.name, id, value }))),
      { concurrency: 1 }
    ).pipe(Effect.orDie);
  const instanceOf = (row: unknown) =>
    Effect.gen(function* () {
      if (!P.hasProperty(row, "type") || !P.isString(row.type)) {
        return Option.none<Type.Instance<Type.Any>>();
      }
      const type = view.get(row.type);
      if (Option.isNone(type)) {
        return Option.none<Type.Instance<Type.Any>>();
      }
      const decoded = yield* Schema.decodeEffect(rowSchema(type.value))(row).pipe(Effect.option);
      return Option.map(decoded, ({ id: _id, type: instanceType, ...fields }) => ({
        type: P.isString(instanceType) ? instanceType : type.value.name,
        fields,
        statements: OpenStatement.empty,
      }));
    });
  return {
    ontology: view,
    nodes: registry,
    collectionOf: (type) => type.name,
    rowSchema,
    fieldSchema: (type, field) =>
      field === "id"
        ? Option.some(Schema.String)
        : Option.fromUndefinedOr(fieldsOf[type.name]?.[field]),
    rowsOf,
    instanceOf,
  };
};
