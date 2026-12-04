/**
 * A Legation mutation class as an Effect UI Command, so `update` issues it and
 * the journal, not Effect UI's optimistic patches, carries the write.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";
import * as Client from "./Client.js";
import * as Mutation from "./Mutator.js";
import { ReadError } from "./StreamQuery.js";

/** What a write fails with, as a Schema: the four errors of `ClientView.ClientViewError`. */
export const WriteError = ReadError;

/** {@inheritDoc WriteError} */
export type WriteError = ReadError;

/** A {@link Service} was given its mutation's own key as its name, which names the mutation's client body. */
export class CommandNameError extends Schema.TaggedError<
  CommandNameError,
  { readonly brand: unique symbol }
>()("CommandNameError", { mutation: Schema.String, message: Schema.String }) {}

/** The authoritative outcome of an acknowledged write (`ClientEngine.MutationOutcome`), as a Schema. */
export const Outcome = Schema.Union([
  Schema.TaggedStruct("applied", {}),
  Schema.TaggedStruct("rejected", { reason: Schema.String }),
]);

/** {@inheritDoc Outcome} */
export type Outcome = typeof Outcome.Type;

/** A mutation class whose args are a struct, as Effect UI's Commands take them. */
export type AnyStructService = Mutation.AnyService & {
  readonly args: Schema.Struct<Schema.Struct.Fields>;
};

/**
 * An Effect UI `Command.Service` over a Legation mutation class, as
 * {@link Service} returns it. `layer` attaches the body, `Client.mutate` or
 * `Client.mutateWithAck`, and needs the `Client`.
 */
export interface Service<
  Self,
  M extends AnyStructService,
  Success extends Schema.Top,
> extends Command.Service<Self, string, Mutation.ArgsOf<M>, Success, false, typeof WriteError> {
  /** The Legation mutation class this Command issues. */
  readonly mutation: M;
  /** The body, over the `Client` in context. */
  readonly layer: Layer.Layer<Self, never, Client.Client>;
}

/** The options {@link Service} takes. */
export interface Options<Acknowledge extends boolean> {
  /**
   * The Command's name, in Effect UI's logs and stories, and its service key.
   * Defaults to the mutation's key with `/Command` appended; it cannot be the
   * mutation's own key, which names the mutation's client body in context.
   */
  readonly name?: string | undefined;
  /**
   * Succeed with the authoritative {@link Outcome} (`Client.mutateWithAck`)
   * instead of on journal (`Client.mutate`), so `update` sees a server
   * rejection.
   */
  readonly acknowledge?: Acknowledge | undefined;
  /**
   * Hold the success until the pull that covers the write reveals its
   * confirmed rows, waiting at most this long (`Mutation.afterRefetch`,
   * Effect UI's `Command.afterRefetch`).
   */
  readonly afterRefetch?: Duration.Input | undefined;
}

/**
 * Turn a Legation mutation class into an Effect UI Command:
 *
 * ```ts
 * class SetTodoCommand extends MutationCommand.Service<SetTodoCommand>()(SetTodo) {}
 *
 * // update: $.run(SetTodoCommand.make({ id, title }).pipe(Command.match({ … })))
 * // The app: Layer.provide(SetTodoCommand.layer, clientLayer)
 * ```
 *
 * The Command declares no `optimistic` patches and no `invalidates`: the
 * mutation's client body is the optimistic write, every stream query over
 * the replica ({@link StreamQuery}) shows it at once, and the overlay drops
 * when the authoritative effect is observed. Runs are `concurrent`, since the
 * journal already applies every mutation once, in order. A run fails only
 * when the journal does, so the Command's `error` is the Client's.
 *
 * The mutation's args must be a struct (a fields record), as Effect UI's
 * Command args are.
 */
export const Service: <Self>() => <
  M extends AnyStructService,
  const Acknowledge extends boolean = false,
>(
  mutation: M,
  options?: Options<Acknowledge>
) => Service<Self, M, [Acknowledge] extends [true] ? typeof Outcome : Component.NoopSchema> =
  () =>
  (mutation: AnyStructService, options: Options<boolean> = {}): any => {
    // Built at runtime from the mutation class's own args Schema, so the
    // implementation is `any` beneath the declared type, as Effect UI's and
    // Legation's own class builders are.
    const name = options.name ?? `${mutation.key}/Command`;
    if (name === mutation.key) {
      throw new CommandNameError({
        mutation: mutation.key,
        message: `The Command over "${mutation.key}" needs a name of its own`,
      });
    }
    const issue = (args: Mutation.ArgsOf<typeof mutation>): Mutation.AnyIssued => {
      const issued = mutation.make(args);
      return options.afterRefetch === undefined
        ? issued
        : Mutation.afterRefetch(issued, options.afterRefetch);
    };
    if (options.acknowledge === true) {
      const Base = Command.Service<unknown>()(name, {
        args: mutation.args,
        error: WriteError,
        success: Outcome,
      });
      const layer = Base.toLayer(
        Effect.map(
          Client.Client,
          (client) => (args: Mutation.ArgsOf<typeof mutation>) => client.mutateWithAck(issue(args))
        )
      );
      return Object.assign(Base, { mutation, layer });
    }
    const Base = Command.Service<unknown>()(name, { args: mutation.args, error: WriteError });
    const layer = Base.toLayer(
      Effect.map(
        Client.Client,
        (client) => (args: Mutation.ArgsOf<typeof mutation>) => client.mutate(issue(args))
      )
    );
    return Object.assign(Base, { mutation, layer });
  };
