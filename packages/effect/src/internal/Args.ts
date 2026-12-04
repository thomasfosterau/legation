/**
 * The `args` option `Query.Service` and `Mutation.Service` share, shaped as
 * Effect UI's: a fields record or a Schema.
 */
import * as Schema from "effect/Schema";

/** A Schema args are decoded and encoded with: one that needs no services, so the wire can carry them. */
export type ArgsCodec = Schema.Codec<any, any>;

/** What `args` accepts: a fields record, wrapped in `Schema.Struct`, or any {@link ArgsCodec}. */
export type ArgsInput = ArgsCodec | { readonly [field: string]: ArgsCodec };

/** The args Schema of an `args` input: the Schema itself, or the struct a fields record makes. */
export type ArgsSchema<In extends ArgsInput> = In extends ArgsCodec
  ? In
  : In extends Schema.Struct.Fields
    ? Schema.Struct<In>
    : never;

/** The args input of a class that declares none: an empty fields record. */
export type NoArgs = {};

/** The args of a call: optional when an empty object satisfies them, as Effect UI's `make` takes them. */
export type MakeArgs<Args> = {} extends Args ? [args?: Args] : [args: Args];

/** The args Schema of an `args` input, built at runtime. */
export const argsSchemaOf = (args: ArgsInput | undefined): ArgsCodec =>
  args === undefined ? Schema.Struct({}) : Schema.isSchema(args) ? args : Schema.Struct(args);
