/**
 * FanoutTopics
 *
 * The pure topic algebra of ADR-0023: fan-out is publish/subscribe over
 * **derived topics**, and the fan-out layer never evaluates a predicate.
 * For a node type `C` the topic space is the coarse topic `C` plus fine
 * topics `C/field=value`, allowed only for fields in the node's
 * **derivable set** (its `one`-edge keys + declared `hintKeys`) — declared
 * on the Node, so registration and write-derivation cannot disagree.
 *
 * Soundness by construction: a window registers the finest topic its
 * predicate legally allows (an equality conjunct on a derivable field),
 * and a write emits every derivable-set topic for its **old and new**
 * values — so any write that can affect a fine-registered window emits
 * that window's topic. Over-poking is harmless (pull is the correctness
 * path); under-poking is impossible.
 */

import * as Arr from "effect/Array";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import type { ChangeHint } from "./Backend.js";
import { fieldValue } from "./internal/EncodedField.js";
import type * as Node from "./Node.js";
import type * as Predicate from "./Predicate.js";
import type * as Subset from "./Subset.js";

/** A fan-out topic: `collection` (coarse) or `collection/field=value` (fine). */
export type Topic = string;

/** The coarse topic of a collection: every write to it publishes here. */
export const coarse = (collection: string): Topic => collection;

/** A fine topic: a graph location (`reviews/productId=p-1` IS that edge). */
export const fine = (collection: string, field: string, value: string | number | boolean): Topic =>
  `${collection}/${field}=${String(value)}`;

/** The collection a topic belongs to (both coarse and fine). */
export const collectionOf = (topic: Topic): string => {
  const slash = topic.indexOf("/");
  return slash === -1 ? topic : topic.slice(0, slash);
};

/** The derivable set of every node in a registry, keyed by collection. */
export const derivableSets = (
  nodes: Node.NodeRegistry
): ReadonlyMap<string, ReadonlySet<string>> => {
  const map = new Map<string, ReadonlySet<string>>();
  Arr.forEach(nodes.nodes, ([type, node]) => {
    const fields = new Set<string>(node.hintKeys);
    Arr.forEach(R.values(node.edges), (edge) => {
      if (P.isTagged(edge, "one")) fields.add(edge.via);
    });
    map.set(type, fields);
  });
  return map;
};

const isLiteral = (value: unknown): value is string | number | boolean =>
  P.isString(value) || P.isNumber(value) || P.isBoolean(value);

/** The equality conjuncts of a predicate (a bare Compare or an And of them). */
const eqConjuncts = (
  predicate: Predicate.Predicate
): ReadonlyArray<{ readonly field: string; readonly value: string | number | boolean }> => {
  if (P.isTagged(predicate, "Compare") && predicate.op === "eq" && isLiteral(predicate.value)) {
    return [{ field: predicate.field, value: predicate.value }];
  }
  if (P.isTagged(predicate, "And")) return predicate.predicates.flatMap(eqConjuncts);
  return [];
};

/**
 * The finest topic a window's predicate legally allows: an equality
 * conjunct on a derivable field → that fine topic (every row in the
 * window carries the value, so every affecting write derives it);
 * anything else → the coarse topic.
 */
export const topicForSubset = (
  subset: Subset.Subset,
  derivable: ReadonlySet<string> | undefined
): Topic => {
  const conjunct =
    derivable === undefined
      ? undefined
      : eqConjuncts(subset.where).find((candidate) => derivable.has(candidate.field));
  return conjunct === undefined
    ? coarse(subset.collection)
    : fine(subset.collection, conjunct.field, conjunct.value);
};

/**
 * The topics one written row derives: the coarse topic plus a fine topic
 * per derivable field of its **old and new** values — an update that moves
 * a row between parents pokes both edge windows; a delete derives from the
 * old row; a value-less write degrades to coarse alone.
 */
export const topicsForWrite = (
  collection: string,
  derivable: ReadonlySet<string> | undefined,
  values: { readonly oldValue?: unknown; readonly newValue?: unknown }
): ReadonlySet<Topic> => {
  const topics = new Set<Topic>([coarse(collection)]);
  if (derivable === undefined) return topics;
  Arr.forEach([values.oldValue, values.newValue], (value) => {
    if (!P.isObjectOrArray(value)) return;
    Arr.forEach(derivable, (field) => {
      const literal = fieldValue(value, field);
      if (isLiteral(literal)) topics.add(fine(collection, field, literal));
    });
  });
  return topics;
};

/**
 * The topics a batch of change hints derives: each hint's coarse topic plus
 * {@link topicsForWrite} over every changed row's old and new values (a hint
 * naming no ids derives from the rows its values carry). This is what a
 * publish hands the broker, so a writer outside any room derives the same
 * topics a room does.
 */
export const topicsForHints = (
  hints: ReadonlyArray<ChangeHint>,
  derivable: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlySet<Topic> => {
  const topics = new Set<Topic>();
  Arr.forEach(hints, (hint) => {
    const values = new Map(hint.values?.map(({ id, value }) => [id, value]) ?? []);
    const olds = new Map(hint.oldValues?.map(({ id, value }) => [id, value]) ?? []);
    topics.add(coarse(hint.collection));
    const ids = Arr.isReadonlyArrayNonEmpty(hint.ids) ? hint.ids : [...values.keys()];
    Arr.forEach(ids, (id) => {
      Arr.forEach(
        topicsForWrite(hint.collection, derivable.get(hint.collection), {
          oldValue: olds.get(id),
          newValue: values.get(id),
        }),
        (topic) => {
          topics.add(topic);
        }
      );
    });
  });
  return topics;
};

/**
 * An entity a writer names without its row: its collection, and the values it
 * knows of the collection's derivable fields (`one`-edge keys and `hintKeys`).
 */
export interface EntityRef {
  readonly collection: string;
  readonly keys?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * The topics a batch of entities derives: each collection's coarse topic, plus
 * a fine topic per key in its derivable set. It is {@link topicsForWrite} over
 * the keys alone, so a writer that knows which entities changed, but not their
 * rows, pokes the windows leased on them. A key outside the derivable set
 * derives nothing, since no window can lease it; a window leased on a
 * derivable field the writer leaves out converges on its next pull.
 */
export const topicsForEntities = (
  entities: ReadonlyArray<EntityRef>,
  derivable: ReadonlyMap<string, ReadonlySet<string>>
): ReadonlySet<Topic> => {
  const topics = new Set<Topic>();
  Arr.forEach(entities, (entity) =>
    Arr.forEach(
      topicsForWrite(entity.collection, derivable.get(entity.collection), {
        newValue: entity.keys ?? {},
      }),
      (topic) => {
        topics.add(topic);
      }
    )
  );
  return topics;
};
