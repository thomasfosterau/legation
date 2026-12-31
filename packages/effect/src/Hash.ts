/**
 * Hash
 *
 * A stable, order-independent content hash, used as a row version when a
 * backend exposes no native version token (CONTEXT.md: row version). The hash
 * changes iff the canonical value changes — exactly what CVR diffing needs —
 * so adapters that sync plain values (the JSON:API and SQL reference backends)
 * share one implementation here rather than each rolling their own.
 */

import * as Base64Url from "effect/encoding/Base64Url";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Sha256 from "./internal/Sha256.js";

/** One key of an object key list, in sorted order, with its quoted `"key":` prefix. */
interface SortedKey {
  readonly key: string;
  readonly prefix: string;
}

// Rows of one collection share a handful of key lists, so the sort and the
// key quoting are done once per list (keyed by the list in insertion order,
// each key length-prefixed so no two lists share an id) rather than once per
// object. Bounded: past `KEY_LIST_LIMIT` lists it starts over.
const KEY_LIST_LIMIT = 1024;
const keyLists = MutableHashMap.empty<string, ReadonlyArray<SortedKey>>();

const sortedKeysOf = (keys: ReadonlyArray<string>): ReadonlyArray<SortedKey> => {
  const id = keys.map((key) => `${key.length}:${key}`).join("");
  return Option.getOrElse(MutableHashMap.get(keyLists, id), () => {
    if (MutableHashMap.size(keyLists) >= KEY_LIST_LIMIT) MutableHashMap.clear(keyLists);
    const sorted = keys.toSorted().map((key) => ({ key, prefix: `${JSON.stringify(key)}:` }));
    MutableHashMap.set(keyLists, id, sorted);
    return sorted;
  });
};

const canonical = (value: unknown): string => {
  if (!Predicate.isObjectOrArray(value)) return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const sorted = sortedKeysOf(Object.keys(value));
  return `{${sorted.map(({ key, prefix }) => `${prefix}${canonical(value[key])}`).join(",")}}`;
};

/**
 * A canonical, key-order-insensitive JSON serialisation: two structurally
 * equal values always produce the same string, whatever the order their keys
 * were written in. The correct basis for cache/subscription keys derived from
 * args objects (where `JSON.stringify` would key on insertion order and split
 * one logical subscription across two entries).
 */
export const canonicalJson = (value: unknown): string => canonical(value);

/**
 * A content-hash row version: SHA-256 over the canonical value, cut to 128 bits (22 base64url
 * characters). Two values a client can choose never share one, so a changed row is never taken
 * for the row a client already holds.
 */
export const contentHash = (value: unknown): string =>
  Base64Url.encode(Sha256.digest(new TextEncoder().encode(canonical(value))).subarray(0, 16));

/**
 * 32-bit FNV-1a over a string's UTF-16 code units, for spreading keys over buckets. Anyone can find
 * two strings with one hash, so it never identifies a value: that is {@link contentHash}. Stored row
 * indexes and room names depend on its values, so they must never change.
 */
export const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
};
