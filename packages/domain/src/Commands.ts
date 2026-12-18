/**
 * Commands
 *
 * A rooted aggregate's commands as named legation mutations, one per command
 * (`<aggregate>/<command tag>`), whose args are the instance's encoded id and
 * the command's JSON form. The client body decides the command offline with
 * `Aggregate.decide` against the instance its replica holds and writes the
 * accepted state's rows; the server handler executes it against the
 * aggregate's repository, in a transaction of its own, and writes the rows
 * the backend syncs. The server is the authority: a client whose decision
 * differs is rebased onto the server's rows on its next pull.
 */

import * as Arr from "effect/Array";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import {
  BackendError,
  type Backend,
  type MemoryBackend,
  Mutation,
  MutationRejected,
} from "@thomasfosterau/legation";
import {
  Aggregate,
  Decision,
  FieldRole,
  type Outbox as OutboxModule,
  type Repository,
  Transaction,
  type Type,
} from "@thomasfosterau/effect-domain";
import type { Collections } from "./Collections.js";
import * as JsonCodec from "./internal/JsonCodec.js";

/** The args of a command's mutation: the instance's encoded id and the command. */
export interface Args<C> {
  readonly id: string;
  readonly command: C;
}

/** The services the server handlers of aggregate `Name` execute its commands with. */
export type Services<Name extends string> =
  | Repository.For<Name>
  | OutboxModule.Outbox
  | Transaction.Transaction;

/** A rooted aggregate's commands as mutations, as {@link make} derives them. */
export interface Commands<Name extends string, Id, Command extends Aggregate.Tagged> {
  /** The aggregate's name. */
  readonly name: Name;
  /** One mutation definition per command, named `<aggregate>/<command tag>`. */
  readonly mutators: ReadonlyArray<Mutation.AnyMutator>;
  /** The mutation that carries `command` to the instance `id`, for `Client.mutate`. */
  readonly issue: (id: Id, command: Command) => Mutation.AnyIssued;
  /** The client bodies, for `Client.make`'s `mutations`. */
  readonly registry: Mutation.MutatorRegistry;
  /**
   * The server handlers, for `MemoryBackend.make`: each executes its command
   * with the services `services` gives for the push's sync context.
   */
  readonly handlers: (
    services: (context: Backend.SyncContext) => Context.Context<Services<Name>>
  ) => Readonly<Record<string, MemoryBackend.BackendHandler>>;
}

/** The options of {@link make}. */
export interface Options {
  /** The collections the aggregate's instances are synced in. */
  readonly collections: Collections;
  /**
   * The commit a client decides a command with: `Aggregate.currentCommit` by
   * default. A tenant-scoped app passes one carrying the client's tenant.
   */
  readonly commit?: Effect.Effect<Aggregate.Commit>;
}

/** A command schema's tag, read from its encoded `_tag` literal. */
const tagOf = (aggregate: string, schema: Schema.Top): string => {
  const encoded = SchemaAST.toEncoded(schema.ast);
  const tag =
    SchemaAST.isObjects(encoded) &&
    Arr.findFirst(encoded.propertySignatures, (signature) => signature.name === "_tag").pipe(
      Option.map((signature) => signature.type),
      Option.filter(SchemaAST.isLiteral),
      Option.map((literal) => literal.literal),
      Option.filter(P.isString),
      Option.getOrUndefined
    );
  if (!P.isString(tag)) {
    throw new globalThis.Error(`legation-domain: a command of ${aggregate} has no _tag literal`);
  }
  return tag;
};

/** The mutation name of `tag` on `aggregate`. */
const nameOf = (aggregate: string, tag: string): string => `${aggregate}/${tag}`;

/** Failures a server handler retries: the push is aborted and the client pushes it again. */
const transient = (error: unknown): boolean =>
  P.isTagged(error, "VersionConflict") || P.isTagged(error, "TransientFailure");

/** Whether `type` has a field no row holds, so a replica's instance of it is incomplete. */
const hasSensitive = (type: Type.Any): boolean =>
  Arr.isReadonlyArrayNonEmpty(FieldRole.fieldsWith(type, "sensitive"));

/**
 * Derive the mutations of `aggregate`'s commands.
 *
 * The client body reads the instance from the replica (its row in its own
 * instance type's collection, the one that holds all its synced fields),
 * decides with `Aggregate.decide` and writes the accepted state's rows; with
 * no such row it decides as for a new instance. A rejection
 * writes nothing: the mutation is still pushed, and the server's verdict
 * stands. An instance whose type has a sensitive field is not decided on the
 * client, since its rows lack that field (`FIELD-003`); its command waits for
 * the server.
 *
 * The server handler decodes the args, runs `Aggregate.execute` inside
 * `Transaction.atomically` and writes the executed state's rows through the
 * backend's writer. A rejection, including `AggregateNotFound`,
 * `CrossTenantAccess` and `InstanceArchived`, is a `MutationRejected` with the
 * rejection's tag as its reason, so the client drops its optimistic rows on
 * the next pull; a `VersionConflict` or `TransientFailure` is a
 * `BackendError`, which aborts the push for the client to retry. The handler
 * reads nothing through the writer, so a backend never re-runs it for a read
 * that changed.
 *
 * Throws when a command schema has no `_tag` literal.
 */
export const make = <
  Root extends Type.Any,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
>(
  aggregate: Aggregate.Rooted<Root, Members, Id, Event, Command, Rejection>,
  options: Options
): Commands<Root["name"], Id, Command> => {
  const { collections } = options;
  const commit = options.commit ?? Aggregate.currentCommit;
  const id: Schema.Codec<Id, string> = aggregate.id;
  const entries = Arr.map(aggregate.commands, (schema) => {
    const name = nameOf(aggregate.name, tagOf(aggregate.name, schema));
    const args = JsonCodec.typed<Args<Command>>(
      Schema.Struct({ id: Schema.String, command: schema })
    );
    return { name, args, service: Mutation.Service<unknown>()(name, { args }) };
  });
  const decodeId = Schema.decodeUnknownEffect(id);

  const members: ReadonlyArray<Type.Any> = aggregate.members;
  // The instance's row in its own instance type's collection, with that type:
  // whichever member's collection holds a row of that member's own type.
  const ownRow = (writer: Mutation.LocalWriter, encodedId: string) =>
    Effect.findFirstFilter(members, (type) =>
      Effect.map(writer.get(collections.collectionOf(type), encodedId), (row) =>
        P.hasProperty(row, "type") && row.type === type.name
          ? Result.succeed([type, row] as const)
          : Result.failVoid
      )
    );

  /** Writes `instance`'s rows, one in each collection of its extent. */
  const writeRows = <E>(
    writer: {
      readonly put: (collection: string, id: string, value: unknown) => Effect.Effect<void, E>;
    },
    encodedId: string,
    instance: Type.Instance<Type.Any>
  ) =>
    Effect.flatMap(collections.rowsOf(encodedId, instance), (rows) =>
      Effect.forEach(rows, (row) => writer.put(row.collection, row.id, row.value), {
        concurrency: 1,
        discard: true,
      })
    );

  const local: Mutation.LocalHandler<Args<Command>> = (args, writer) =>
    Effect.gen(function* () {
      const decodedId = yield* decodeId(args.id).pipe(Effect.option);
      if (Option.isNone(decodedId)) {
        return;
      }
      const own = yield* ownRow(writer, args.id);
      if (Option.exists(own, ([type]) => hasSensitive(type))) {
        return;
      }
      const current = Option.isSome(own)
        ? yield* collections.instanceOf(own.value[1])
        : Option.none<Type.Instance<Type.Any>>();
      if (Option.isSome(own) && Option.isNone(current)) {
        return;
      }
      // SAFETY: `current` was decoded from the row of its own instance type,
      // one of the aggregate's members, so it is an instance of one of them.
      const state = current as Option.Option<Type.Instance<Members>>;
      const decision = yield* Effect.flatMap(commit, (at) =>
        Aggregate.decide(aggregate, decodedId.value, args.command, state, at)
      ).pipe(Effect.option);
      if (Option.isNone(decision) || Decision.isUnchanged(decision.value)) {
        return;
      }
      yield* writeRows(writer, args.id, decision.value.state);
    });

  const handler =
    (services: (context: Backend.SyncContext) => Context.Context<Services<Root["name"]>>) =>
    (args: Args<Command>, writer: MemoryBackend.BackendWriter, context: Backend.SyncContext) =>
      Effect.gen(function* () {
        const { command, id: encodedId } = args;
        const decodedId = yield* decodeId(encodedId).pipe(
          Effect.mapError((cause) => new MutationRejected({ reason: "InvalidId", cause }))
        );
        const executed = yield* Transaction.atomically(
          Aggregate.execute(aggregate, decodedId, command)
        ).pipe(
          Effect.provideContext(services(context)),
          Effect.mapError((error) =>
            transient(error)
              ? new BackendError({
                  message: `${aggregate.name} could not execute ${command._tag}`,
                  cause: error,
                })
              : new MutationRejected({
                  reason:
                    P.hasProperty(error, "_tag") && P.isString(error._tag)
                      ? error._tag
                      : "Rejected",
                  cause: error,
                })
          )
        );
        yield* writeRows(writer, encodedId, executed.state);
      });

  return {
    name: aggregate.name,
    mutators: Arr.map(entries, (entry) => entry.service.definition),
    issue: (instance, command) => {
      const entry = Arr.findFirst(
        entries,
        (candidate) => candidate.name === nameOf(aggregate.name, command._tag)
      );
      if (Option.isNone(entry)) {
        throw new globalThis.Error(
          `legation-domain: ${aggregate.name} has no command ${command._tag}`
        );
      }
      return entry.value.service.make({ id: Schema.encodeSync(id)(instance), command });
    },
    registry: Mutation.registry(
      Arr.map(entries, (entry) => ({ mutator: entry.service.definition, local }))
    ),
    handlers: (services) =>
      R.fromEntries(
        Arr.map(entries, (entry) => [
          entry.name,
          ((args, writer, context) =>
            Schema.decodeUnknownEffect(entry.args)(args).pipe(
              Effect.mapError((cause) => new MutationRejected({ reason: "InvalidArgs", cause })),
              Effect.flatMap((decoded) => handler(services)(decoded, writer, context))
            )) satisfies MemoryBackend.BackendHandler,
        ])
      ),
  };
};
