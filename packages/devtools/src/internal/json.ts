/**
 * Turns decoded values into JSON for an agent, keeping `Redacted` values a
 * placeholder, and trims results to a size budget as Effect UI's devtools
 * tools do. It walks values of any shape, so it reads them untyped.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/** The placeholder a `Redacted` value becomes. */
export const redacted = { "~redacted": true } as const;

/** A value that is JSON on its own, without walking into it. */
const scalar = (value: unknown): Option.Option<Schema.Json> => {
  if (Redacted.isRedacted(value)) return Option.some(redacted);
  if (Predicate.isNull(value) || Predicate.isString(value) || Predicate.isBoolean(value))
    return Option.some(value);
  if (Predicate.isNumber(value)) return Option.some(Number.isFinite(value) ? value : String(value));
  if (Predicate.isBigInt(value)) return Option.some(String(value));
  if (Predicate.isDate(value)) {
    return Option.some(Number.isNaN(value.getTime()) ? null : value.toISOString());
  }
  return Option.none();
};

/** An `Option`, array, map, set or record, with `item` turning each value inside. */
const compound = (
  value: { readonly [key: PropertyKey]: unknown } | Array<unknown>,
  item: (inner: unknown) => Schema.Json,
  field: (inner: unknown) => Option.Option<Schema.Json>
): Schema.Json => {
  if (Option.isOption(value)) {
    return Option.match(value, {
      onNone: () => ({ _tag: "None" }),
      onSome: (inner) => ({ _tag: "Some", value: item(inner) }),
    });
  }
  if (globalThis.Array.isArray(value)) return Array.map(value, item);
  if (Predicate.isMap(value)) {
    return Array.map(Array.fromIterable(value), ([key, inner]) => [item(key), item(inner)]);
  }
  if (Predicate.isSet(value)) return Array.map(Array.fromIterable(value), item);
  return Record.filterMap(value, (inner) => Result.fromOption(field(inner), () => undefined));
};

const plain = (value: unknown, seen: Set<object>): Option.Option<Schema.Json> =>
  Option.orElse(scalar(value), () => {
    if (!Predicate.isObjectOrArray(value)) return Option.none();
    if (seen.has(value)) return Option.some("~cycle");
    seen.add(value);
    const field = (inner: unknown) => plain(inner, seen);
    const json = compound(value, (inner) => Option.getOrNull(field(inner)), field);
    seen.delete(value);
    return Option.some(json);
  });

/**
 * A decoded value as JSON: `Redacted` values become {@link redacted}, dates
 * ISO strings, bigints and non-finite numbers strings, `Option`s tagged
 * objects, maps and sets arrays. Functions and symbols are left out.
 */
export const toJson = (value: unknown): Schema.Json => Option.getOrNull(plain(value, new Set()));

/** The most bytes of JSON a tool result carries before it becomes an outline. */
const budget = 24_000;

const JsonText = Schema.fromJsonString(Schema.Json);

/** A JSON value as text. */
export const stringify = (json: Schema.Json): string => Schema.encodeSync(JsonText)(json);

const sizeOf = (value: Schema.Json): number => stringify(value).length;

const isJsonArray = (json: Schema.Json): json is Schema.JsonArray => globalThis.Array.isArray(json);

const isJsonObject = (json: Schema.Json): json is Schema.JsonObject => Predicate.isObject(json);

/** The JSON kind of a value that is neither an array nor an object. */
const kindOf = (json: Schema.Json): string =>
  Predicate.isNull(json)
    ? "null"
    : Predicate.isString(json)
      ? "string"
      : Predicate.isNumber(json)
        ? "number"
        : "boolean";

const summary = (child: Schema.Json): Schema.Json => {
  const bytes = sizeOf(child);
  if (isJsonArray(child)) return { type: "array", bytes, size: child.length };
  if (isJsonObject(child)) return { type: "object", bytes, size: Record.size(child) };
  return bytes > 200 ? { type: kindOf(child), bytes } : child;
};

const outline = (value: Schema.Json): Schema.Json =>
  isJsonArray(value)
    ? Array.map(value, summary)
    : isJsonObject(value)
      ? Record.map(value, summary)
      : { type: kindOf(value), bytes: sizeOf(value) };

/** The subtree of `value` at `path`, or a message naming the missing key. */
const select = (
  value: Schema.Json,
  path: ReadonlyArray<string | number>
): Result.Result<Schema.Json, string> => {
  const start: Result.Result<Schema.Json, string> = Result.succeed(value);
  return Array.reduce(path, start, (at, key) =>
    Result.flatMap(at, (json) => {
      const child: Option.Option<Schema.Json> = isJsonArray(json)
        ? Predicate.isNumber(key)
          ? Array.get(json, key)
          : Option.none()
        : isJsonObject(json)
          ? Record.get<string, Schema.Json>(json, String(key))
          : Option.none();
      return Result.fromOption(
        child,
        () => `No value at ${stringify(path)}: ${stringify(key)} is missing`
      );
    })
  );
};

/**
 * `value` (or its subtree at `path`) when it fits the {@link budget}, else
 * an outline of it and a note to read a subtree with `path`.
 */
export const withinBudget = (
  value: Schema.Json,
  path: ReadonlyArray<string | number> = []
): Result.Result<Schema.Json, string> =>
  Result.map(select(value, path), (selected) =>
    sizeOf(selected) <= budget
      ? selected
      : {
          "~outline": outline(selected),
          note: `Over ${budget} bytes: pass path to read a subtree.`,
        }
  );
