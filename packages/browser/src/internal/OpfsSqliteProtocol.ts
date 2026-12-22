/**
 * The messages between an OPFS/SQLite store and the dedicated worker that owns its database
 * (ADR-0042). Both ends decode what they receive, since the two can be different builds: a page
 * spawns the worker from its build, and a service worker from another build may hold the port.
 */

import * as Schema from "effect/Schema";

/** The protocol version a connect message carries. A worker refuses a version it does not speak. */
export const VERSION = 1;

/** The `_tag` of the message that hands a worker a port to serve. */
export const CONNECT = "legation/opfs-sqlite/connect";

/** A batch operation, as `AtomicKeyValue` spells it. */
const Op = Schema.Union([
  Schema.TaggedStruct("Set", { key: Schema.String, value: Schema.String }),
  Schema.TaggedStruct("Remove", { key: Schema.String }),
]);

const id = Schema.Int;

/** What the store asks of the worker. `id` pairs a request with its response. */
export const Request = Schema.Union([
  Schema.TaggedStruct("Get", { id, key: Schema.String }),
  Schema.TaggedStruct("Apply", { id, ops: Schema.Array(Op) }),
  Schema.TaggedStruct("ReadPrefix", { id, prefix: Schema.String }),
  Schema.TaggedStruct("Clear", { id }),
  Schema.TaggedStruct("Size", { id }),
]);
export type Request = typeof Request.Type;

/** An entry as `ReadPrefix` returns it. */
export const Entry = Schema.Struct({ key: Schema.String, value: Schema.String });
export type Entry = typeof Entry.Type;

/**
 * What an `Ok` carries: `Get`'s value or `null` when there is none (structured clone carries no
 * `Option`), `ReadPrefix`'s entries, `Size`'s count, and `null` for the rest.
 */
export const Value = Schema.Union([Schema.Null, Schema.String, Schema.Finite, Schema.Array(Entry)]);
export type Value = typeof Value.Type;

/** The worker's answer to one request: `Ok` with the request's {@link Value}, or `Failed` with why. */
export const Response = Schema.Union([
  Schema.TaggedStruct("Ok", { id, value: Value }),
  Schema.TaggedStruct("Failed", { id, message: Schema.String }),
]);
export type Response = typeof Response.Type;

/** The message a page posts to the worker, transferring the port the worker is to serve. */
export const Connect = Schema.Struct({
  _tag: Schema.Literal(CONNECT),
  version: Schema.Int,
  port: Schema.Unknown,
});
export type Connect = typeof Connect.Type;
