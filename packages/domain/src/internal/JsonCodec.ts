/**
 * JsonCodec
 *
 * The JSON codecs of an effect-domain declaration's fields, commands and
 * parameters, asserted service-free. A type's fields, a command and a read's
 * parameters are plain data that pure handlers decide over, so none declares
 * a decoding service, but their declared types erase that to `unknown`. This
 * module is private; `effect/avoid-any` and `effect/no-chained-type-assertions`
 * are off for it alone, in the root `vite.config.ts`.
 */

import type * as Record from "effect/Record";
import * as Schema from "effect/Schema";

/** A JSON codec whose decoded and encoded forms are not tracked. */
export type Json = Schema.Codec<unknown, unknown>;

/** `schema`'s JSON codec (`Schema.toCodecJson`), service-free. */
export const json = (schema: Schema.Top): Json =>
  // SAFETY: a declaration's schemas declare no decoding or encoding services.
  Schema.toCodecJson(schema) as unknown as Json;

/** `Schema.OptionFromNullOr` over `schema`'s JSON codec, service-free. */
export const nullable = (schema: Schema.Top): Json =>
  // SAFETY: as `json`; `OptionFromNullOr` adds no service.
  Schema.OptionFromNullOr(Schema.toCodecJson(schema)) as unknown as Json;

/** The struct of JSON `fields`, as a codec of records to records. */
export const record = (
  fields: Record.ReadonlyRecord<string, Json>
): Schema.Codec<Record.ReadonlyRecord<string, unknown>, Record.ReadonlyRecord<string, unknown>> =>
  // SAFETY: a struct of service-free JSON codecs decodes a record of their
  // values from a record of their JSON forms.
  Schema.Struct(fields);

/** `schema`'s JSON codec, typed by what the caller knows `schema` decodes to. */
export const typed = <A>(schema: Schema.Top): Schema.Codec<A, unknown> =>
  // SAFETY: the caller passes a schema whose `Type` is `A` (a command
  // struct, a read's parameters), declared with no services.
  Schema.toCodecJson(schema) as unknown as Schema.Codec<A, unknown>;
