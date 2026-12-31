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
 * field, each supertype's only that supertype's. A type with translatable
 * fields adds a `localisation` field: the instance's every locale (ADR-0012
 * in effect-domain), each facet with the translatable fields that row holds,
 * so a client serves any locale from its replica with {@link Collections.resolve}.
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { FilterPolicy, Node } from "@thomasfosterau/legation";
import { LanguageRange } from "@thomasfosterau/effect-ext/Langtag";
import {
  FieldRole,
  Locale,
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
  Record.ReadonlyRecord<string, unknown>,
  Record.ReadonlyRecord<string, unknown>
>;

/** One row an instance is stored as: its collection, its id and its encoded value. */
export interface Row {
  readonly collection: string;
  readonly id: string;
  readonly value: Record.ReadonlyRecord<string, unknown>;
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
  /**
   * `row` as the first locale of `preferences` it carries serves it: each
   * preference by RFC 4647 lookup (the exact tag, then its prefixes), the
   * row's base locale when none matches, as `Locale.resolve` serves an
   * instance. A translatable field the chosen locale lacks keeps its base
   * value. A row with no `localisation` is served as it is, with no locale.
   * Pure, so switching language reads the replica and fetches nothing.
   */
  readonly resolve: <Value>(row: Value, preferences: ReadonlyArray<string>) => Resolved<Value>;
}

/** A row as {@link Collections.resolve} serves it, and the locale served. */
export interface Resolved<Value> {
  /** The locale served, `none` for a row whose instance has no locale written. */
  readonly locale: Option.Option<string>;
  readonly value: Value;
}

/** The row field that holds an instance's locales, beside its declared fields. */
export const localisationField = "localisation";

/** What {@link Collections.resolve} reads of a row's `localisation`. */
const RowLocales = Schema.Struct({
  base: Schema.String,
  facets: Schema.Record(
    Schema.String,
    Schema.Struct({ fields: Schema.Record(Schema.String, Schema.Unknown) })
  ),
});
const decodeRowLocales = Schema.decodeUnknownOption(RowLocales);

const resolve = <Value>(row: Value, preferences: ReadonlyArray<string>): Resolved<Value> => {
  const locales = Predicate.hasProperty(row, localisationField)
    ? decodeRowLocales(row[localisationField])
    : Option.none();
  return Option.match(locales, {
    onNone: () => ({ locale: Option.none(), value: row }),
    onSome: ({ base, facets }) => {
      const served = Option.getOrElse(
        LanguageRange.lookup(preferences, [base, ...Record.keys(facets)]),
        () => base
      );
      return {
        locale: Option.some(served),
        value: Option.match(Record.get(facets, served), {
          onNone: () => row,
          onSome: (facet) => ({
            ...row,
            ...Record.filter(facet.fields, (_, name) => Predicate.hasProperty(row, name)),
          }),
        }),
      };
    },
  });
};

/** The `Option` declaration's type id, as `Schema.Option` annotates it. */
const optionRepresentation = "effect/schema/Option";

/** The value schema of an `Option` field, `none` for any other. */
const optionValue = (schema: Schema.Top): Option.Option<Schema.Top> => {
  const ast = schema.ast;
  return SchemaAST.isDeclaration(ast) &&
    ast.annotations?.["representation"] !== undefined &&
    Predicate.hasProperty(ast.annotations["representation"], "id") &&
    ast.annotations["representation"].id === optionRepresentation
    ? Option.fromUndefinedOr(Array.head(ast.typeParameters).pipe(Option.getOrUndefined)).pipe(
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
const rowFields = (type: Type.Any): Record.ReadonlyRecord<string, FieldSchema> => {
  const exposed: Schema.Struct.Fields = FieldRole.exposedFields(type);
  if (Record.has(exposed, localisationField)) {
    throw new globalThis.Error(
      `legation-domain: ${type.name} declares a field "${localisationField}", which its rows hold its locales in`
    );
  }
  const fields: Record.ReadonlyRecord<string, FieldSchema> = {
    type: Schema.String,
    ...Record.map(exposed, (field) => jsonField(Schema.make(field.ast))),
  };
  return Option.match(localisationCodec(type), {
    onNone: () => fields,
    onSome: (codec) => Record.set(fields, localisationField, codec),
  });
};

/** The JSON codec of the `localisation` field of `type`'s rows, `none` without translatable fields. */
const localisationCodec = (type: Type.Any) => {
  const exposed: Schema.Struct.Fields = FieldRole.exposedFields(type);
  const translatable = Record.filter(exposed, (field) => FieldRole.has(field, "translatable"));
  return Record.isEmptyRecord(translatable)
    ? Option.none()
    : Option.some(Schema.OptionFromNullOr(Schema.toCodecJson(Locale.schemaFor(translatable))));
};

/** `localisation` with each facet narrowed to the translatable fields a row holds. */
const localisationFor = (
  fields: Record.ReadonlyRecord<string, FieldSchema>,
  instance: Type.Instance<Type.Any>
): Option.Option<Locale.Localisation> =>
  Option.map(Option.fromUndefinedOr(instance.localisation), (locales) => ({
    ...locales,
    facets: Record.map(locales.facets, (facet) => ({
      ...facet,
      fields: Record.filter(facet.fields, (_, name) => Record.has(fields, name)),
    })),
  }));

/**
 * Every row field a predicate can compare, with its literal kind: the
 * kind `FilterPolicy` derives from the encoded schema, where it can.
 */
const filterable = (
  fields: Record.ReadonlyRecord<string, FieldSchema>
): Readonly<Record<string, FilterPolicy.FilterableInput>> =>
  Record.fromEntries(
    Array.map(
      Array.filter(
        Record.toEntries(fields),
        ([, schema]) => FilterPolicy.kindOf(schema) !== undefined
      ),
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
  const fieldsOf: Record.ReadonlyRecord<
    string,
    Record.ReadonlyRecord<string, FieldSchema>
  > = Record.fromEntries(Array.map(view.types, (type) => [type.name, rowFields(type)] as const));
  const schemas = Record.map(fieldsOf, (fields) =>
    JsonCodec.record({ id: Schema.String, ...fields })
  );
  const registry = Node.registry(
    Array.map(view.types, (type) => {
      const fields = fieldsOf[type.name] ?? {};
      const kinds = filterable(fields);
      return Node.make(type.name, {
        attributes: fields,
        filterable: kinds,
        sortable: Record.keys(kinds),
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
        Array.filter(view.types, (candidate) => Array.contains(type.ancestors, candidate.name)),
    });
  const rowsOf = (id: string, instance: Type.Instance<Type.Any>) =>
    Effect.forEach(
      ancestry(instance.type),
      (type) => {
        const fields = fieldsOf[type.name] ?? {};
        const plain: Record.ReadonlyRecord<string, unknown> = {
          id,
          ...Record.filter(instance.fields, (_, name) => Record.has(fields, name)),
          type: instance.type,
        };
        return Schema.encodeEffect(rowSchema(type))(
          Record.has(fields, localisationField)
            ? Record.set(plain, localisationField, localisationFor(fields, instance))
            : plain
        ).pipe(Effect.map((value): Row => ({ collection: type.name, id, value })));
      },
      { concurrency: 1 }
    ).pipe(Effect.orDie);
  const instanceOf = (row: unknown) =>
    Effect.gen(function* () {
      if (!Predicate.hasProperty(row, "type") || !Predicate.isString(row.type)) {
        return Option.none<Type.Instance<Type.Any>>();
      }
      const type = view.get(row.type);
      if (Option.isNone(type)) {
        return Option.none<Type.Instance<Type.Any>>();
      }
      const decoded = yield* Schema.decodeEffect(rowSchema(type.value))(row).pipe(Effect.option);
      const locales = yield* Option.match(localisationCodec(type.value), {
        onNone: () => Effect.succeed(Option.none<Locale.Localisation>()),
        onSome: (codec) =>
          Schema.decodeUnknownEffect(codec)(
            Predicate.hasProperty(row, localisationField) ? row[localisationField] : null
          ).pipe(Effect.orElseSucceed(Option.none<Locale.Localisation>)),
      });

      return Option.map(
        decoded,
        ({ id: _id, type: instanceType, [localisationField]: _locales, ...fields }) => {
          const instance: Type.Instance<Type.Any> = {
            type: Predicate.isString(instanceType) ? instanceType : type.value.name,
            fields,
            statements: OpenStatement.empty,
          };
          return Option.match(locales, {
            onNone: () => instance,
            onSome: (localisation): Type.Instance<Type.Any> => ({ ...instance, localisation }),
          });
        }
      );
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
    resolve,
  };
};
