/**
 * RequestLimits
 *
 * How much one request may ask of the sync server. A client chooses the size of
 * everything it sends, and the server's work grows with it, so the server
 * refuses a request over these before it resolves an identity or reads a row.
 */

import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { Predicate as RowPredicate } from "./Predicate.js";
import type {
  PresenceRequest,
  PullRequest,
  PushRequest,
  ReadRequest,
  SharedPullRequest,
} from "./Protocol.js";
import type { Subset } from "./Subset.js";

/**
 * The most one request may carry. Each has a default ({@link defaults}) well
 * above what this engine's client sends; `Infinity` turns one off.
 */
export interface RequestLimits {
  /** Mutations in one push. The client sends at most 512 at a time. Default 1,000. */
  readonly mutations: number;
  /**
   * Subsets in one request: a pull's subscriptions, named ones and shared
   * collections together, or a read's subsets. Default 500.
   */
  readonly subsets: number;
  /** Nodes in one subset's `where`. Default 1,000. */
  readonly filterNodes: number;
  /** Nodes in all of a request's `where`s together. Default 10,000. */
  readonly requestFilterNodes: number;
  /** Values in all of a request's `In` and `NotIn` lists together. Default 100,000. */
  readonly listValues: number;
  /** Terms in one subset's `orderBy`. Default 16. */
  readonly orderBy: number;
  /** Characters in a client group id, a client id or a cookie. Default 1,024. */
  readonly idLength: number;
  /** Rows one read returns, a row counted once for each subset it is in. Default 100,000. */
  readonly readRows: number;
}

/** The limits a server applies when it is given none. */
export const defaults: RequestLimits = {
  mutations: 1000,
  subsets: 500,
  filterNodes: 1000,
  requestFilterNodes: 10_000,
  listValues: 100_000,
  orderBy: 16,
  idLength: 1024,
  readRows: 100_000,
};

/** What a request asked for that is over its limit, as a message for its sender. */
export type Excess = Option.Option<string>;

/** `count` of `what` against `limit`: the message when it is over. */
export const over = (what: string, count: number, limit: number): Excess =>
  count > limit
    ? Option.some(`The request has ${count} ${what}; this server accepts at most ${limit}`)
    : Option.none();

const tooLong = (what: string, value: string, limit: number): Excess =>
  value.length > limit
    ? Option.some(
        `The request's ${what} is longer than the ${limit} characters this server accepts`
      )
    : Option.none();

/** A filter's size: its nodes, and the values its lists hold. */
interface FilterSize {
  readonly nodes: number;
  readonly values: number;
}

const childrenOf = (predicate: RowPredicate): ReadonlyArray<RowPredicate> =>
  Match.value(predicate).pipe(
    Match.tag("And", "Or", (node) => node.predicates),
    Match.tag("Not", (node) => [node.predicate]),
    Match.tag("Exists", (node) => [node.where]),
    Match.orElse(() => [])
  );

const listLength = (predicate: RowPredicate): number =>
  Predicate.isTagged(predicate, "In") || Predicate.isTagged(predicate, "NotIn")
    ? predicate.values.length
    : 0;

/** Measure a filter level by level, not by recursion: its depth is the client's choice. */
const sizeOf = (where: RowPredicate): FilterSize => {
  const top: ReadonlyArray<RowPredicate> = [where];
  const nodes = Array.flatten(
    Array.unfold(top, (level) =>
      Array.isReadonlyArrayEmpty(level)
        ? Option.none()
        : Option.some([level, Array.flatMap(level, childrenOf)] as const)
    )
  );
  return {
    nodes: nodes.length,
    values: Array.reduce(nodes, 0, (sum, node) => sum + listLength(node)),
  };
};

/** The first check that found an excess. */
const firstOf = (checks: ReadonlyArray<Excess>): Excess => Option.firstSomeOf(checks);

const subsetsExcess = (
  limits: RequestLimits,
  subsets: ReadonlyArray<Subset>,
  others: number
): Excess => {
  const count = over("subsets", subsets.length + others, limits.subsets);
  if (Option.isSome(count)) return count;
  const sizes = Array.map(subsets, (subset) => sizeOf(subset.where));
  const largest = Array.reduce(sizes, 0, (most, size) => Math.max(most, size.nodes));
  const total = Array.reduce(sizes, { nodes: 0, values: 0 }, (sum, size) => ({
    nodes: sum.nodes + size.nodes,
    values: sum.values + size.values,
  }));
  const longestOrder = Array.reduce(subsets, 0, (most, subset) =>
    Math.max(most, subset.orderBy.length)
  );
  return firstOf([
    over("filter conditions in one subset", largest, limits.filterNodes),
    over("filter conditions", total.nodes, limits.requestFilterNodes),
    over("values in its filters' lists", total.values, limits.listValues),
    over("sort terms in one subset", longestOrder, limits.orderBy),
  ]);
};

/** Whether a client group id is over {@link RequestLimits.idLength}. */
export const group = (limits: RequestLimits, clientGroupId: string): Excess =>
  tooLong("client group id", clientGroupId, limits.idLength);

/** What a push asks for over `limits`, if anything. */
export const push = (limits: RequestLimits, request: PushRequest): Excess =>
  firstOf([
    group(limits, request.clientGroupId),
    over("mutations", request.mutations.length, limits.mutations),
    Option.flatten(
      Option.map(
        Array.findFirst(
          request.mutations,
          (mutation) => mutation.clientId.length > limits.idLength
        ),
        (mutation) => tooLong("client id", mutation.clientId, limits.idLength)
      )
    ),
  ]);

/** What a pull asks for over `limits`, if anything. */
export const pull = (limits: RequestLimits, request: PullRequest): Excess =>
  firstOf([
    group(limits, request.clientGroupId),
    tooLong("cookie", request.cookie ?? "", limits.idLength),
    subsetsExcess(
      limits,
      request.subscriptions,
      (request.namedSubscriptions?.length ?? 0) + (request.sharedCollections?.length ?? 0)
    ),
  ]);

/** What a read asks for over `limits`, if anything. */
export const read = (limits: RequestLimits, request: ReadRequest): Excess =>
  firstOf([group(limits, request.clientGroupId), subsetsExcess(limits, request.subsets, 0)]);

/** What a shared pull asks for over `limits`, if anything. */
export const sharedPull = (limits: RequestLimits, request: SharedPullRequest): Excess =>
  firstOf([
    tooLong("cookie", request.cookie ?? "", limits.idLength),
    subsetsExcess(limits, [request.subscription], 0),
  ]);

/** What a presence request asks for over `limits`, if anything: the ids it names. */
export const presence = (limits: RequestLimits, request: PresenceRequest): Excess =>
  firstOf([
    group(limits, request.clientGroupId),
    tooLong("row id", request.id, limits.idLength),
    tooLong("peer id", request.peer, limits.idLength),
  ]);
