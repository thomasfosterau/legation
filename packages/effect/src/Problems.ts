/**
 * Problems: the one sink for diagnostics, the misconfigurations and suspect
 * usage that don't change behaviour, shaped like Effect UI's `Query.Problems`.
 * Operational failures stay log lines.
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ActivityLog from "./ActivityLog.js";

/**
 * Any problem: a tag and a message. Each problem is a tagged class whose other
 * fields name where it arose (a collection, a column, a mutation id), never a
 * row value or a credential.
 */
export interface Any {
  readonly _tag: string;
  readonly message: string;
}

/**
 * The sink every problem is reported to. It defaults to
 * `console.warn(problem.message)`; provide {@link layer} with your own function
 * to forward problems elsewhere, or {@link layerLog} to log them.
 */
export const Problems: Context.Reference<(problem: Any) => void> = Context.Reference<
  (problem: Any) => void
>("@thomasfosterau/legation/Problems", {
  defaultValue: () => (problem) => console.warn(problem.message),
});

/**
 * Report `problem` to the current {@link Problems} sink, and to the current
 * `ActivityLog` when one is enabled.
 */
export const report = (problem: Any): Effect.Effect<void> =>
  Effect.map(Problems, (sink) => sink(problem)).pipe(
    Effect.andThen(
      ActivityLog.record(() => ({
        _tag: "ProblemReported",
        problem: { _tag: problem._tag, message: problem.message },
      }))
    ),
    Effect.asVoid
  );

/** A layer that reports every problem to `sink`. */
export const layer = (sink: (problem: Any) => void): Layer.Layer<never> =>
  Layer.succeed(Problems, sink);

/**
 * A layer that logs every problem at `Warning` level through Effect's logger,
 * with the problem as the log's second message, so apps that already ship logs
 * get problems there too. The log runs in its own fiber, with the services the
 * layer was built with.
 */
export const layerLog: Layer.Layer<never> = Layer.effect(
  Problems,
  Effect.map(
    Effect.context(),
    (context) => (problem: Any) =>
      void Effect.runForkWith(context)(Effect.logWarning(problem.message, problem))
  )
);

/**
 * Two registrations share a name, so one of them is unreachable. A registry
 * that throws `DuplicateNameError` keeps throwing; this reports the duplicates
 * a registry accepts, where the later registration wins.
 */
export class DuplicateName extends Schema.TaggedClass<
  DuplicateName,
  { readonly brand: unique symbol }
>()("DuplicateName", {
  /** What was registered twice, such as `host request`. */
  kind: Schema.String,
  /** The name both registrations use. */
  name: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return `Duplicate ${this.kind} name "${this.name}": the later registration wins`;
  }
}

/**
 * An engine host received a related subscription but was built with no
 * collection registry (`registry` or `nodes`), so it answers with no rows.
 */
export class RelatedWithoutRegistry extends Schema.TaggedClass<
  RelatedWithoutRegistry,
  { readonly brand: unique symbol }
>()("RelatedWithoutRegistry", {
  /** The collection the related subscription roots at. */
  collection: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `EngineHost: a related subscription on "${this.collection}" arrived but no collection ` +
      "registry was configured, so it gets no rows; pass `nodes` or `registry`"
    );
  }
}

/**
 * The server settled a rejection for a mutation whose outcome the client had
 * already observed as something else. The server commits one outcome per id,
 * so an invariant broke; the client keeps the outcome it saw.
 */
export class RejectionContradicted extends Schema.TaggedClass<
  RejectionContradicted,
  { readonly brand: unique symbol }
>()("RejectionContradicted", {
  /** The contradicted mutation's id. */
  mutationId: Schema.Int,
  /** The phase the client had already observed. */
  phase: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `ClientEngine: ignoring a rejection of mutation ${this.mutationId}, which contradicts ` +
      `the outcome already observed (${this.phase})`
    );
  }
}

/**
 * A pull found a push committing during every read of its view, so it
 * answered with the watermark read after its patch, and the client may
 * briefly revert an acknowledged mutation. Sustained, it means pushes outpace
 * pulls for one client group.
 */
export class PullViewUnsettled extends Schema.TaggedClass<
  PullViewUnsettled,
  { readonly brand: unique symbol }
>()("PullViewUnsettled", {
  /** How many reads the pull made. */
  attempts: Schema.Int,
  /** The pulling client group. */
  clientGroupId: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `SyncServer.handlePull: a push committed on every one of ${this.attempts} view passes for ` +
      `client group "${this.clientGroupId}"; returning the watermark read after the patch, so a ` +
      "client may briefly revert an acknowledged mutation"
    );
  }
}

/**
 * A client mutator's local handler ran differently the second time over the
 * same rows: it changed its own args (`MutatedArgs`), or wrote different rows
 * or values (`DifferentWrites`), because it reads a clock, `Math.random` or
 * state it keeps. The engine replays handlers on every rebase, so the
 * optimistic view will shift under the user. Reported once per mutator and kind.
 */
export class HandlerNotReplayable extends Schema.TaggedClass<
  HandlerNotReplayable,
  { readonly brand: unique symbol }
>()("HandlerNotReplayable", {
  /** The mutator whose handler differed. */
  mutator: Schema.String,
  /** What differed between the two runs. */
  kind: Schema.Literals(["MutatedArgs", "DifferentWrites"]),
}) {
  /** The problem's text. */
  get message(): string {
    return this.kind === "MutatedArgs"
      ? `ClientEngine: the local handler of mutator "${this.mutator}" changed its args; ` +
          "handlers are replayed on every rebase, so they must treat their args as read-only"
      : `ClientEngine: the local handler of mutator "${this.mutator}" wrote differently when run ` +
          "twice over the same rows; handlers are replayed on every rebase, so their writes must " +
          "depend only on their args and the rows they read";
  }
}

/**
 * A write {@link Paced} was holding could not be journaled, so it is lost: its
 * mutator refused the args, or the store failed.
 */
export class BufferedWriteLost extends Schema.TaggedClass<
  BufferedWriteLost,
  { readonly brand: unique symbol }
>()("BufferedWriteLost", {
  /** The mutator the write was for. */
  mutator: Schema.String,
  /** The key it was held under. */
  key: Schema.String,
  /** Why the engine refused it. */
  reason: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return `Paced: the write held for "${this.key}" of mutator "${this.mutator}" is lost: ${this.reason}`;
  }
}

/**
 * A mutator's optimistic write landed on a row no active subscription admits,
 * as it was or as written, so the confirmed patch never carries it and the
 * write disappears from the view once the mutation is confirmed. Reported
 * once per mutator and collection; deletes never report.
 */
export class UncoveredWrite extends Schema.TaggedClass<
  UncoveredWrite,
  { readonly brand: unique symbol }
>()("UncoveredWrite", {
  /** The mutator whose local handler wrote the row. */
  mutator: Schema.String,
  /** The collection the row is in. */
  collection: Schema.String,
  /** The row's id. */
  id: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `ClientEngine: mutator "${this.mutator}" wrote row "${this.id}" in "${this.collection}", ` +
      "which no subscription covers before or after the write, so the write disappears once " +
      "the mutation is confirmed; subscribe to a read that holds the row"
    );
  }
}

/**
 * `Accounts` was opened with one unlock method alone, and one its user can lose
 * through nothing they did, such as a passkey. A locked account's unsent work
 * is lost with it, so offer another: a recovery code, say.
 */
export class UnlockMethodAlone extends Schema.TaggedClass<
  UnlockMethodAlone,
  { readonly brand: unique symbol }
>()("UnlockMethodAlone", {
  /** The method's name. */
  method: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `Accounts: "${this.method}" is the only unlock method, and whoever loses it loses the unsent ` +
      "work of a locked account; offer another in `unlockWith`, such as `Unlock.recoveryCode`"
    );
  }
}

/**
 * The server did not accept the credentials of an account that is open and not
 * active, so it stopped syncing; the others go on. Once it has new ones, call
 * `accounts.resume`.
 */
export class AccountRefused extends Schema.TaggedClass<
  AccountRefused,
  { readonly brand: unique symbol }
>()("AccountRefused", {
  /** The account's fingerprint. */
  identity: Schema.String,
}) {
  /** The problem's text. */
  get message(): string {
    return (
      `Accounts: the server refused the credentials of the open account "${this.identity}", so it ` +
      "stopped syncing; call `accounts.resume` once it has new ones"
    );
  }
}
