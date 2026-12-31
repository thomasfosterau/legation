/**
 * AtomFamily
 *
 * `Atom.family` keyed by a string the caller derives from the argument, so
 * two arguments with the same key share an Atom while it is in use. This
 * module is private.
 */

import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import { Atom } from "effect/reactivity";

/** A family argument whose identity is its key alone. */
class Keyed<A> implements Equal.Equal {
  constructor(
    readonly key: string,
    readonly value: A
  ) {}

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof Keyed && that.key === this.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/**
 * Memoise `make` per `keyOf(arg)` with `Atom.family`: the same key yields the
 * same value while something holds it (a mounted atom is held by its
 * registry), and the entry is dropped once the value is collected.
 */
export const keyed = <A, T extends object>(
  keyOf: (arg: A) => string,
  make: (arg: A) => T
): ((arg: A) => T) => {
  const family = Atom.family((arg: Keyed<A>) => make(arg.value));
  return (arg) => family(new Keyed(keyOf(arg), arg));
};
