/**
 * A Legation read class as an Effect UI stream query, so a component lists it
 * in `queries` and every watcher of one args shares one `Client.observe`.
 */
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query as UiQuery } from "effect/ui";
import * as Client from "./Client.js";
import * as Defined from "./Defined.js";
import {
  MutatorError,
  QueryError,
  StoreError,
  SyncRejectedError,
  TransportError,
} from "./Errors.js";
import * as LegationQuery from "./Query.js";

/** What a read fails with, as a Schema: the errors of `ClientView.ClientViewError`. */
export const ReadError = Schema.Union([
  MutatorError,
  StoreError,
  TransportError,
  SyncRejectedError,
  QueryError,
]);

/** {@inheritDoc ReadError} */
export type ReadError = typeof ReadError.Type;

/** The Schema of a read class's rows: its `success` when it has one, else the rows as they are. */
export type SuccessSchema<S extends LegationQuery.AnyService> = Schema.Codec<
  LegationQuery.SuccessOf<S>,
  unknown
>;

/**
 * An Effect UI `UiQuery.StreamService` over a Legation read class, as
 * {@link Service} returns it. `layer` attaches the stream, the read's
 * `Client.observeAnswers`, and needs the `Client`.
 */
export interface Service<Self, S extends LegationQuery.AnyService> extends UiQuery.StreamService<
  Self,
  S["key"],
  S["args"],
  SuccessSchema<S>,
  typeof ReadError
> {
  /** The Legation read class this query follows. */
  readonly read: S;
  /** The stream function, over the `Client` in context. */
  readonly layer: Layer.Layer<Self, never, Client.Client>;
}

/** The options {@link Service} takes. */
export interface Options {
  /**
   * How long a cold replica's first answer waits for rows before the query
   * shows it empty. A read with no rows yet and no pull that covers it shows
   * nothing until it has either, or until this passes (offline, say).
   * Defaults to `"2 seconds"`.
   */
  readonly coldGrace?: Duration.Input | undefined;
  /**
   * How long Effect UI keeps the stream open once nothing watches it.
   * Legation then holds the read's windows for the read class's own idle
   * time to live. Defaults to Effect UI's.
   */
  readonly idleTimeToLive?: Duration.Input | undefined;
  /** Effect UI invalidation tags. */
  readonly tags?: ReadonlyArray<UiQuery.Tag> | undefined;
}

/** Rows a read class gives no Schema for: passed through, encoded as they are. */
const opaqueRows = (name: string): Schema.Codec<unknown, unknown> =>
  Schema.declare((input: unknown): input is unknown => Predicate.isNotUndefined(input), {
    identifier: `${name}/Rows`,
  });

/** What the gate holds: whether it has opened, and the answer it holds back until then. */
interface GateState<A> {
  readonly open: boolean;
  readonly held: Option.Option<A>;
}

/** One event of a gated read: an answer, or the end of the cold grace. */
type Gated<A> =
  | { readonly _tag: "Answer"; readonly answer: LegationQuery.Answer<A> }
  | { readonly _tag: "Grace" };

/** The end of the cold grace, as an event of a read of `A`. */
const graceEnded = <A>(): Gated<A> => ({ _tag: "Grace" });

/**
 * The answers' rows, from the first one that is complete or holds rows, or
 * the latest once the grace has passed. Until then the query waits, so a
 * cold replica's empty `partial` answer never replaces a server-rendered
 * result.
 */
const gate = <A, E, R>(
  answers: Stream.Stream<LegationQuery.Answer<A>, E, R>,
  grace: Duration.Input
): Stream.Stream<A, E, R> =>
  Stream.merge(
    answers.pipe(Stream.map((answer): Gated<A> => ({ _tag: "Answer", answer }))),
    Stream.fromEffect(Effect.as(Effect.sleep(grace), graceEnded<A>()))
  ).pipe(
    Stream.mapAccum(
      (): GateState<A> => ({ open: false, held: Option.none() }),
      (state, event): readonly [GateState<A>, ReadonlyArray<A>] => {
        if (Predicate.isTagged(event, "Answer")) {
          // An answer that is not an array (rows decoded by `success`) always holds rows.
          const { rows, completeness } = event.answer;
          const holdsRows = !Array.isArray(rows) || Array.isReadonlyArrayNonEmpty(rows);
          return state.open || completeness === "complete" || holdsRows
            ? [{ open: true, held: Option.none() }, [rows]]
            : [{ open: false, held: Option.some(rows) }, []];
        }
        // The grace has passed: show what is held, and every answer after it.
        return [{ open: true, held: Option.none() }, state.open ? [] : Option.toArray(state.held)];
      }
    )
  );

/**
 * Turn a Legation read class into an Effect UI stream query:
 *
 * ```ts
 * class OpenTodosQuery extends StreamQuery.Service<OpenTodosQuery>()(OpenTodos) {}
 *
 * // A component: queries: { todos: { query: OpenTodosQuery, args: { listId } } }
 * // The app: Layer.provide(OpenTodosQuery.layer, clientLayer)
 * ```
 *
 * The stream is the read's `Client.observeAnswers`, so the optimistic
 * overlay of every journaled mutation reaches each watcher through it, and
 * the overlay drops when the authoritative effect is observed: no Effect UI
 * `optimistic` patch or `invalidates` is needed. The query's name and args
 * are the read class's. Its rows are decoded by the class's `success` when it
 * has one; otherwise they pass through Effect UI's dehydration as they are,
 * which is enough for rows of plain JSON values. A Legation app seeds the
 * replica with `Hydration` instead, which carries every type.
 *
 * Effect UI's `invalidate` closes and reopens the stream, which re-reads the
 * replica; to pull from the server, use the read class's own `invalidate`.
 */
export const Service: <Self>() => <S extends LegationQuery.AnyService>(
  read: S,
  options?: Options
) => Service<Self, S> =
  () =>
  (read: LegationQuery.AnyService, options: Options = {}): any => {
    // Built at runtime from the read class's own Schemas, so the
    // implementation is `any` beneath the declared type, as Effect UI's and
    // Legation's own class builders are.
    const grace = options.coldGrace ?? "2 seconds";
    const Base = UiQuery.StreamService<unknown>()(read.key, {
      args: read.args,
      success: read.success ?? opaqueRows(read.key),
      error: ReadError,
      ...Defined.fields({ idleTimeToLive: options.idleTimeToLive, tags: options.tags }),
    });
    const layer = Base.toLayer(
      Effect.map(
        Client.Client,
        (client) => (args: LegationQuery.ArgsOf<typeof read>) =>
          gate(client.observeAnswers(read, args), grace)
      )
    );
    return Object.assign(Base, { read, layer });
  };
