/**
 * FilterPolicy
 *
 * The **filterable set** (ADR-0028 rule d): the attributes of a
 * node a client may filter or sort by, each with the operators it accepts
 * and the literal kind its values must carry. Declared on the Node
 * (`Node.make`'s `filterable` / `sortable` options), carried onto the
 * derived Collection exactly as `indexes` is, and enforced by
 * `Authorization.authorize` before an auth filter is AND-ed in and before
 * `Backend.evaluate` runs — so an undeclared column is unreachable by
 * construction, not by the good behaviour of every evaluator.
 *
 * Two things are server-authored and therefore exempt from the check: the
 * auth filter's own predicate, and the subsets a named-query resolver
 * produces (`SyncServer` authorises those with `origin: "server"`).
 *
 * The operator vocabulary is the grammar's full core (ADR-0028 §3):
 * `eq ne lt lte gt gte in nin isnull`. `NotIn` is checked as `nin` and
 * `IsNull` (negated or not) as `isnull`; so are their older wire forms,
 * `Not(In)` and a `Compare` against a `null` literal (ADR-0028 §5), which
 * an older client may still send.
 */

import * as Array from "effect/Array";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as SchemaAST from "effect/SchemaAST";
import { AuthorizationError, FilterDeclarationError } from "./Errors.js";
import * as Defined from "./Defined.js";
import * as Json from "./internal/Json.js";
import { hasExists, setNames, type Literal, type Predicate as RowPredicate } from "./Predicate.js";
import type { OrderBy } from "./Subset.js";

// ─── Vocabulary ──────────────────────────────────────────────────────────────

/** A comparison operator of the filter grammar (ADR-0028 §3). */
export type FilterOperator = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "nin" | "isnull";

/** Every {@link FilterOperator}, in grammar order. */
export const operators: ReadonlyArray<FilterOperator> = [
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "in",
  "nin",
  "isnull",
];

/**
 * The literal kind of a filterable attribute (ADR-0028 §2(e), §4). The kind
 * cannot always be read off a JS literal — `text` and `instant` are both
 * strings, `integer` and `double` both numbers — so the declaration carries
 * it: the SQL compilers bind and collate by it, and `authorize`
 * checks every client literal against it.
 */
export type LiteralKind = "text" | "integer" | "double" | "boolean" | "instant";

/**
 * A text-matching operator: `contains`, `startsWith` or `endsWith`, matching
 * a text attribute against one string fragment, case-sensitively and by code
 * point (effect-jsonapi's semantics). Not part of the filter grammar
 * (ADR-0028 §3): a subscription never carries one, and only the JSON:API
 * façade evaluates them, over rows a subscription already holds.
 */
export type TextOperator = "contains" | "startsWith" | "endsWith";

/** Every {@link TextOperator}, in effect-jsonapi's order. */
export const textOperators: ReadonlyArray<TextOperator> = ["contains", "startsWith", "endsWith"];

/**
 * One filterable attribute: its literal kind and the operators it accepts.
 * `text` lists the {@link TextOperator}s a façade read may apply to it; they
 * never reach a subscription, so {@link checkWhere} ignores them.
 */
export interface FilterableField {
  readonly kind: LiteralKind;
  readonly operators: ReadonlyArray<FilterOperator>;
  readonly text?: ReadonlyArray<TextOperator>;
}

/** A collection's filterable set: filterable attributes plus sortable ones. */
export interface FilterDeclaration {
  readonly filterable: Readonly<Record<string, FilterableField>>;
  readonly sortable: ReadonlyArray<string>;
}

/**
 * The per-field form `Node.make` accepts: the operators alone (the kind is
 * derived from the attribute schema), or operators with an explicit kind
 * (required where derivation cannot tell, e.g. an `instant` stored as text)
 * and the {@link TextOperator}s a façade read may apply (a `text` field only).
 */
export type FilterableInput =
  | ReadonlyArray<FilterOperator>
  | {
      readonly operators: ReadonlyArray<FilterOperator>;
      readonly kind?: LiteralKind;
      readonly text?: ReadonlyArray<TextOperator>;
    };

/**
 * What a key field (the identity attribute, or a `one`-edge's `via` field) is
 * filterable by when nothing else is declared: `eq` / `in` over text — the
 * shape edge windows (`fk = parent`, `identity IN (…)`) and allow-set auth
 * filters already depend on.
 */
export const keyDefaults: FilterableField = { kind: "text", operators: ["eq", "in"] };

/**
 * The declaration a collection with nothing declared but its identity
 * attribute is checked against: that attribute by `eq` / `in`, sortable by
 * it (ADR-0026's tie-break).
 */
export const bareFor = (identity: string): FilterDeclaration => ({
  filterable: { [identity]: keyDefaults },
  sortable: [identity],
});

/**
 * The declaration a collection with no declaration at all is checked
 * against: `id` by `eq` / `in`, sortable by `id`. The floor for a collection
 * the registry does not know — there is no node to read an identity
 * attribute off, so the default name is all that can be assumed.
 */
export const bare: FilterDeclaration = bareFor("id");

// ─── Kind derivation ─────────────────────────────────────────────────────────

const INT_CHECK_ID = "effect/schema/isInt";

/** Whether any check on the node (recursing into groups) is `Schema.isInt`. */
const hasIntCheck = (checks: Option.Option<SchemaAST.Checks>): boolean =>
  Option.exists(checks, (present) =>
    present.some((check) =>
      Predicate.isTagged(check, "FilterGroup")
        ? hasIntCheck(Option.some(check.checks))
        : check.annotations?.representation?.id === INT_CHECK_ID
    )
  );

/** The kind of a literal schema, by the JS type of its literal. */
const kindOfLiteral: (literal: SchemaAST.LiteralValue) => Option.Option<LiteralKind> =
  Match.type<SchemaAST.LiteralValue>().pipe(
    Match.withReturnType<Option.Option<LiteralKind>>(),
    Match.when(Match.string, () => Option.some("text")),
    Match.when(Match.number, () => Option.some("double")),
    Match.when(Match.boolean, () => Option.some("boolean")),
    Match.orElse(() => Option.none())
  );

/** The one kind shared by a union's non-null members (`NullOr`, `optional`, `Literals`). */
const kindOfUnion = (members: ReadonlyArray<SchemaAST.AST>): Option.Option<LiteralKind> =>
  Option.flatMap(
    Option.all(
      members
        .filter(
          (member) =>
            !Predicate.isTagged(member, "Null") && !Predicate.isTagged(member, "Undefined")
        )
        .map(kindOfAst)
    ),
    (kinds) => {
      const distinct = Array.dedupe(kinds);
      return distinct.length === 1 ? Array.head(distinct) : Option.none();
    }
  );

const kindOfAst: (ast: SchemaAST.AST) => Option.Option<LiteralKind> =
  Match.type<SchemaAST.AST>().pipe(
    Match.withReturnType<Option.Option<LiteralKind>>(),
    Match.tag("String", () => Option.some("text")),
    Match.tag("Number", (ast) =>
      Option.some(hasIntCheck(Option.fromUndefinedOr(ast.checks)) ? "integer" : "double")
    ),
    Match.tag("Boolean", () => Option.some("boolean")),
    Match.tag("Literal", (ast) => kindOfLiteral(ast.literal)),
    // `kindOfUnion` reads `kindOfAst` only when called.
    Match.tag("Union", (ast) => kindOfUnion(ast.types)),
    Match.orElse(() => Option.none())
  );

/**
 * The default literal kind of an attribute, read off its schema's **encoded**
 * form (the wire type a client literal is compared with): a `String` is
 * `text`, a `Number` is `double` unless it carries `Schema.isInt` (then
 * `integer`), a `Boolean` is `boolean`; literals and nullable / optional
 * unions resolve to their members' one kind. `instant` is never derived — a
 * string is a string on the wire — so an instant attribute declares its kind
 * explicitly. `undefined` where nothing can be said (a declaration such as
 * `Schema.Date`, an object, an array).
 */
export const kindOf = (schema: { readonly ast: SchemaAST.AST }): LiteralKind | undefined =>
  Option.getOrUndefined(kindOfAst(SchemaAST.toEncoded(schema.ast)));

// ─── Resolution (definition time) ────────────────────────────────────────────

/** What {@link resolve} needs from a node definition. */
export interface ResolveOptions {
  readonly collection: string;
  /** The scalar attributes, by field name — the kind derivation source. */
  readonly attributes: Readonly<Record<string, { readonly ast: SchemaAST.AST }>>;
  /**
   * The attribute supplying the row id — a node's declared identity, or
   * `"id"` when it declares none. Always sortable (ADR-0026's tie-break).
   */
  readonly identity?: string | undefined;
  /**
   * The key fields defaulting to {@link keyDefaults}: the identity attribute
   * plus every `one`-edge `via`.
   */
  readonly keyFields: ReadonlyArray<string>;
  readonly filterable?: Readonly<Record<string, FilterableInput>> | undefined;
  readonly sortable?: ReadonlyArray<string> | undefined;
}

/**
 * Resolve a node's declaration: the key defaults first, then each declared
 * field with its operators and its explicit or derived kind; `sortable`
 * always includes the identity attribute. A field the row does not carry, or
 * an attribute whose kind cannot be derived and is not given, is a
 * definition-time defect (a thrown {@link FilterDeclarationError}), never a
 * runtime failure.
 */
export const resolve = (options: ResolveOptions): FilterDeclaration => {
  const known = HashSet.fromIterable([...options.keyFields, ...Record.keys(options.attributes)]);
  const filterable: Record<string, FilterableField> = {};
  Array.forEach(Record.toEntries(options.filterable ?? {}), ([field, input]) => {
    assertRowField(options, known, field, "filterable");
    filterable[field] = resolveField(options, field, normaliseInput(input));
  });
  Array.forEach(options.sortable ?? [], (field) => {
    assertRowField(options, known, field, "sortable");
  });
  return withKeyDefaults(
    options.keyFields,
    filterable,
    options.sortable ?? [],
    options.identity ?? "id"
  );
};

/** The operators-only shorthand (`Array.isArray` does not narrow a `ReadonlyArray`). */
const isOperatorList = (input: FilterableInput): input is ReadonlyArray<FilterOperator> =>
  globalThis.Array.isArray(input);

/** One field's declaration with the operators-only shorthand expanded. */
type DeclaredField = {
  readonly operators: ReadonlyArray<FilterOperator>;
  readonly kind?: LiteralKind;
  readonly text?: ReadonlyArray<TextOperator>;
};

/** The declared form of one field, with the operators-only shorthand expanded. */
const normaliseInput = (input: FilterableInput): DeclaredField =>
  isOperatorList(input) ? { operators: input } : input;

/** A declared field must be a field of the row. */
const assertRowField = (
  options: ResolveOptions,
  known: HashSet.HashSet<string>,
  field: string,
  role: "filterable" | "sortable"
): void => {
  if (HashSet.has(known, field)) return;
  throw new FilterDeclarationError({
    collection: options.collection,
    field,
    message: `Collection "${options.collection}" declares ${role} field "${field}", which is not a field of its row`,
  });
};

/** One field's resolved entry: its explicit or derived kind plus its operators. */
const resolveField = (
  options: ResolveOptions,
  field: string,
  declared: DeclaredField
): FilterableField => {
  const attribute = options.attributes[field];
  const kind = declared.kind ?? (attribute === undefined ? keyDefaults.kind : kindOf(attribute));
  if (kind === undefined) {
    throw new FilterDeclarationError({
      collection: options.collection,
      field,
      message: `Collection "${options.collection}" cannot derive a literal kind for filterable field "${field}"; declare its kind explicitly (text, integer, double, boolean or instant)`,
    });
  }
  const text = Array.dedupe(declared.text ?? []);
  if (Array.isReadonlyArrayNonEmpty(text) && kind !== "text") {
    throw new FilterDeclarationError({
      collection: options.collection,
      field,
      message: `Collection "${options.collection}" declares text operators on filterable field "${field}", whose kind is "${kind}"; text operators match text only`,
    });
  }
  return {
    kind,
    operators: Array.dedupe(declared.operators),
    ...Defined.fields({ text: Array.isReadonlyArrayNonEmpty(text) ? text : undefined }),
  };
};

/**
 * Overlay a declaration on the key defaults: every key field (the identity
 * attribute, a `one`-edge / relationship key) is filterable by at least `eq`
 * / `in` — a declaration naming one **widens** it, never replaces it,
 * because the engine's own edge windows (`fk = parent`, `identity IN (…)`)
 * depend on those operators — and the identity attribute is always sortable
 * (ADR-0026's tie-break). Shared by the Node resolution above and
 * `Collection.filterDeclarationOf`.
 *
 * `identity` is the attribute supplying the row id, `"id"` when the
 * definition names none — so a node identified by `username` gets `username`
 * sortable and no phantom `id`.
 */
export const withKeyDefaults = (
  keyFields: ReadonlyArray<string>,
  filterable: Readonly<Record<string, FilterableField>>,
  sortable: ReadonlyArray<string>,
  identity: string = "id"
): FilterDeclaration => {
  const merged: Record<string, FilterableField> = {};
  Array.forEach(keyFields, (field) => {
    merged[field] = keyDefaults;
  });
  Array.forEach(Record.toEntries(filterable), ([field, declared]) => {
    const base = merged[field];
    merged[field] =
      base === undefined
        ? declared
        : {
            ...declared,
            operators: Array.dedupe([...base.operators, ...declared.operators]),
          };
  });
  return { filterable: merged, sortable: Array.dedupe([identity, ...sortable]) };
};

// ─── Enforcement (request time) ──────────────────────────────────────────────

const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;
/** `Date#toISOString`'s fixed-width UTC form (ADR-0028 §2(e)). */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Whether a (non-null) literal is a value of the kind. */
export const matchesKind = (kind: LiteralKind, value: Literal): boolean => kindHolds(kind, value);

const kindHolds = Match.fn((kind: LiteralKind, _value: Literal) => kind).pipe(
  Match.withReturnType<boolean>(),
  Match.when("text", (_kind, _, value) => Predicate.isString(value)),
  Match.when("instant", (_kind, _, value) => Predicate.isString(value) && INSTANT.test(value)),
  Match.when("double", (_kind, _, value) => Predicate.isNumber(value) && Number.isFinite(value)),
  Match.when(
    "integer",
    (_kind, _, value) =>
      Predicate.isNumber(value) &&
      Number.isSafeInteger(value) &&
      value >= INT4_MIN &&
      value <= INT4_MAX
  ),
  Match.when("boolean", (_kind, _, value) => Predicate.isBoolean(value)),
  Match.exhaustive
);

const deny = (collection: string, message: string): AuthorizationError =>
  new AuthorizationError({ message: `Collection "${collection}": ${message}`, collection });

/** What `field` declares. The field is the client's text: an inherited property (`constructor`) is none. */
const declaredField = (declaration: FilterDeclaration, field: string) =>
  Object.hasOwn(declaration.filterable, field) ? declaration.filterable[field] : undefined;

const fieldCheck = (
  collection: string,
  declaration: FilterDeclaration,
  field: string,
  operator: FilterOperator
): Option.Option<AuthorizationError> => {
  const declared = declaredField(declaration, field);
  if (declared === undefined) {
    return Option.some(
      deny(
        collection,
        `field "${field}" is not filterable (filterable: ${Record.keys(declaration.filterable).join(", ")})`
      )
    );
  }
  if (!declared.operators.includes(operator)) {
    return Option.some(
      deny(
        collection,
        `field "${field}" is not filterable with "${operator}" (declared: ${declared.operators.join(", ")})`
      )
    );
  }
  return Option.none();
};

const literalCheck = (
  collection: string,
  declaration: FilterDeclaration,
  field: string,
  operator: FilterOperator,
  value: Literal
): Option.Option<AuthorizationError> => {
  const kind = declaredField(declaration, field)?.kind;
  return value !== null && kind !== undefined && matchesKind(kind, value)
    ? Option.none()
    : Option.some(
        deny(
          collection,
          `literal ${Json.stringify(value)} for field "${field}" ("${operator}") does not match its kind "${kind}"`
        )
      );
};

/** An `In` node checked as `in`, or as `nin` when it sits under `Not`. */
const inCheck = (
  collection: string,
  declaration: FilterDeclaration,
  node: { readonly field: string; readonly values: ReadonlyArray<Literal> },
  operator: "in" | "nin"
): Option.Option<AuthorizationError> => {
  const failed = fieldCheck(collection, declaration, node.field, operator);
  if (Option.isSome(failed)) return failed;
  return Array.findFirst(node.values, (value) =>
    literalCheck(collection, declaration, node.field, operator, value)
  );
};

/** Whether a `Compare` is the wire form of `isnull` (a null literal on `eq` / `ne`; ADR-0028 §5). */
const isNullTest = (node: { readonly op: string; readonly value: Literal }): boolean =>
  node.value === null && (node.op === "eq" || node.op === "ne");

/**
 * Check a client-authored predicate against a collection's declaration:
 * every `Compare` / `In` names a declared field with that operator and a
 * literal of the field's kind; `Exists` is refused anywhere (only an auth
 * filter may introduce it); the connectives recurse. `undefined` means the
 * predicate is admissible.
 *
 * `NotIn` is `nin` and `IsNull` is `isnull` whether or not it is negated.
 * The older wire forms, `Not(In)` and a `Compare` against a null literal
 * (negated under `Not`), are checked against the same operators, so a
 * `nin`-only declaration admits both `NotIn` and `Not(In)` and an
 * `in`-only one admits neither.
 */
export const checkWhere = (
  collection: string,
  declaration: FilterDeclaration,
  where: RowPredicate
): AuthorizationError | undefined =>
  Option.getOrUndefined(checkNode(where, collection, declaration));

// The connective cases reach `checkNode` (through `connectiveCheck` /
// `notCheck`) only when called.
const checkNode = Match.fn(
  (where: RowPredicate, _collection: string, _declaration: FilterDeclaration) => where
).pipe(
  Match.withReturnType<Option.Option<AuthorizationError>>(),
  Match.tag("True", () => Option.none()),
  Match.tag("Compare", (where, _, collection, declaration) =>
    compareCheck(collection, declaration, where)
  ),
  Match.tag("In", (where, _, collection, declaration) =>
    inCheck(collection, declaration, where, "in")
  ),
  Match.tag("NotIn", (where, _, collection, declaration) =>
    inCheck(collection, declaration, where, "nin")
  ),
  Match.tag("IsNull", (where, _, collection, declaration) =>
    fieldCheck(collection, declaration, where.field, "isnull")
  ),
  Match.tag("And", "Or", (where, _, collection, declaration) =>
    connectiveCheck(collection, declaration, where.predicates)
  ),
  Match.tag("Not", (where, _, collection, declaration) =>
    notCheck(collection, declaration, where.predicate)
  ),
  Match.tag("Exists", (_where, _, collection) =>
    Option.some(deny(collection, `"Exists" is not allowed in a client predicate`))
  ),
  Match.orElse((where, _, collection) =>
    Option.some(
      deny(collection, `predicate node "${where._tag}" is not allowed in a client predicate`)
    )
  )
);

/**
 * What a client predicate may never do, whatever a policy leaves unchecked:
 * name a server's set or reach into another collection with an `Exists`.
 */
export const checkReach = (
  collection: string,
  where: RowPredicate
): AuthorizationError | undefined => {
  if (hasExists(where)) return deny(collection, `"Exists" is not allowed in a client predicate`);
  return Array.isReadonlyArrayEmpty(setNames(where))
    ? undefined
    : deny(collection, `predicate node "InSet" is not allowed in a client predicate`);
};

type CompareNode = Extract<RowPredicate, { readonly _tag: "Compare" }>;

/** A `Compare`: its operator on its field, or `isnull` for the null-literal wire form. */
const compareCheck = (
  collection: string,
  declaration: FilterDeclaration,
  node: CompareNode
): Option.Option<AuthorizationError> => {
  const value = node.value;
  if (value === null) {
    return isNullTest(node)
      ? fieldCheck(collection, declaration, node.field, "isnull")
      : Option.some(
          deny(
            collection,
            `literal null for field "${node.field}" ("${node.op}") is not a comparable value`
          )
        );
  }
  return Option.orElse(fieldCheck(collection, declaration, node.field, node.op), () =>
    literalCheck(collection, declaration, node.field, node.op, value)
  );
};

/** `And` / `Or`: the first inadmissible operand decides. */
const connectiveCheck = (
  collection: string,
  declaration: FilterDeclaration,
  predicates: ReadonlyArray<RowPredicate>
): Option.Option<AuthorizationError> =>
  Array.findFirst(predicates, (predicate) => checkNode(predicate, collection, declaration));

/** `Not`: `Not(In)` is `nin`, a negated null test is `isnull`, anything else recurses. */
const notCheck = (
  collection: string,
  declaration: FilterDeclaration,
  inner: RowPredicate
): Option.Option<AuthorizationError> => {
  if (Predicate.isTagged(inner, "In")) return inCheck(collection, declaration, inner, "nin");
  if (Predicate.isTagged(inner, "Compare") && isNullTest(inner)) {
    return fieldCheck(collection, declaration, inner.field, "isnull");
  }
  return checkNode(inner, collection, declaration);
};

/** Check a client-authored `orderBy`: every field must be sortable. */
export const checkOrderBy = (
  collection: string,
  declaration: FilterDeclaration,
  orderBy: ReadonlyArray<OrderBy>
): AuthorizationError | undefined => {
  const unsortable = orderBy.find((term) => !declaration.sortable.includes(term.field));
  return unsortable === undefined
    ? undefined
    : deny(
        collection,
        `field "${unsortable.field}" is not sortable (sortable: ${declaration.sortable.join(", ")})`
      );
};

/** {@link checkWhere} then {@link checkOrderBy} over one subset's client-authored parts. */
export const check = (
  collection: string,
  declaration: FilterDeclaration,
  subset: { readonly where: RowPredicate; readonly orderBy: ReadonlyArray<OrderBy> }
): AuthorizationError | undefined =>
  checkWhere(collection, declaration, subset.where) ??
  checkOrderBy(collection, declaration, subset.orderBy);
