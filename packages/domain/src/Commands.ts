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

import * as Array from "effect/Array";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as Unify from "effect/Unify";
import {
  BackendError,
  type Backend,
  Collection,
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
import type { Sql, SqlBackend } from "@thomasfosterau/legation/sql";
import type { Collections, Row } from "./Collections.js";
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

/**
 * A rooted aggregate's commands as mutations, as {@link make} derives them. `S` is what its
 * server handlers need.
 */
export interface Commands<
  Name extends string,
  Id,
  Command extends Aggregate.Tagged,
  S = Services<Name>,
> {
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
    services: (context: Backend.SyncContext) => Context.Context<S>
  ) => Readonly<Record<string, MemoryBackend.BackendHandler>>;
  /**
   * The server handlers, for `SqlBackend.make`, when the application's effect-domain services run
   * on the same `SqlClient` as the backend's executor (`SqlTransaction.layer`, `SqlRepository`,
   * `SqlOutbox`). Then the command's transaction is a savepoint inside the push's, and the rows
   * are upserted into the collections' tables on the same connection, so a mutation's domain
   * write, its rows and the client's mutation id commit together or not at all, and a replayed
   * push is skipped by the backend's ledger: exactly once.
   */
  readonly sqlHandlers: (
    services: (context: Backend.SyncContext) => Context.Context<S>,
    options: SqlRowOptions
  ) => Readonly<Record<string, SqlBackend.SqlHandler>>;
}

/** How {@link Commands.sqlHandlers} writes rows. */
export interface SqlRowOptions {
  /**
   * The table each collection's rows are upserted into, as the backend's `TableMapping` names
   * it. A collection not listed uses a table of its own name. Each table has a column per row
   * field (`id`, `type` and the type's fields), with `id` its primary key; an object or array
   * field is stored as JSON text.
   */
  readonly tables?: Readonly<Record<string, string>>;
  /**
   * The backend's SQL dialect (`Sql.sqlite`, `Sql.postgres`), for quoting, placeholders and
   * booleans. Passed in, so an app without a database never loads `./sql`.
   */
  readonly dialect: Sql.Dialect;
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

/** The part of an Alchemy Domain aggregate's client the server handlers use. */
export interface Client<Command, State, R> {
  readonly send: (command: Command) => Effect.Effect<unknown, Aggregate.Tagged, R>;
  readonly get: (id: string) => Effect.Effect<Option.Option<State>>;
}

/**
 * An Alchemy `Domain.Aggregate`: its client, and the instance each command is for. It leaves out
 * `Effect`'s `Unify` members, which an aggregate class does not match beside another property.
 */
export type Hosted<Command, State, HR, SR> = Omit<
  Effect.Effect<Client<Command, State, SR>, never, HR>,
  typeof Unify.unifySymbol | typeof Unify.typeSymbol | typeof Unify.ignoreSymbol
> & {
  /** `keyOf` is the function from a command to its instance's id; Alchemy types it as optional. */
  readonly definition: { readonly keyOf: unknown };
};

/** The options of {@link make} for an aggregate that effect-domain's `DomainPlatform` hosts. */
export interface HostedOptions<Command, State, HR, SR> extends Options {
  /**
   * The Alchemy `Domain.Aggregate` that the aggregate was made from. The server handlers send
   * each command through its client, so the views and policies of its model run and commit with
   * it. Leave it out and they are skipped. Only the command's own instance has its rows written:
   * one that a policy changes instead reaches no client until a command on it runs.
   */
  readonly client: Hosted<Command, State, HR, SR>;
}

/** A command schema's tag, read from its encoded `_tag` literal. */
const tagOf = (aggregate: string, schema: Schema.Top): string => {
  const encoded = SchemaAST.toEncoded(schema.ast);
  const tag =
    SchemaAST.isObjects(encoded) &&
    Array.findFirst(encoded.propertySignatures, (signature) => signature.name === "_tag").pipe(
      Option.map((signature) => signature.type),
      Option.filter(SchemaAST.isLiteral),
      Option.map((literal) => literal.literal),
      Option.filter(Predicate.isString),
      Option.getOrUndefined
    );
  if (!Predicate.isString(tag)) {
    throw new globalThis.Error(`legation-domain: a command of ${aggregate} has no _tag literal`);
  }
  return tag;
};

/** The mutation name of `tag` on `aggregate`. */
const nameOf = (aggregate: string, tag: string): string => `${aggregate}/${tag}`;

/**
 * What the platform refuses a command with, and an Alchemy client leaves as a defect unless the
 * command declares it. Any other defect is a bug, and stays one.
 */
const refusals: ReadonlyArray<string> = [
  "VersionConflict",
  "TransientFailure",
  "CrossTenantAccess",
  "InstanceArchived",
];

const isRefusal = (defect: unknown): defect is Aggregate.Tagged =>
  Predicate.hasProperty(defect, "_tag") &&
  Predicate.isString(defect._tag) &&
  Array.contains(refusals, defect._tag);

/** Failures a server handler retries: the push is aborted and the client pushes it again. */
const transient = (error: unknown): boolean =>
  Predicate.isTagged(error, "VersionConflict") || Predicate.isTagged(error, "TransientFailure");

/** Whether `type` has a field no row holds, so a replica's instance of it is incomplete. */
const hasSensitive = (type: Type.Any): boolean =>
  Array.isReadonlyArrayNonEmpty(FieldRole.fieldsWith(type, "sensitive"));

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * `INSERT … ON CONFLICT (id) DO UPDATE` of one row into `table`, each field bound as its column
 * takes it: JSON text for an object or array, the dialect's boolean for a boolean.
 */
const upsert = Effect.fnUntraced(function* (dialect: Sql.Dialect, table: string, row: Row) {
  const fields = Record.toEntries(row.value);
  const params = yield* Effect.forEach(
    fields,
    ([, field]) =>
      Predicate.isBoolean(field)
        ? Effect.succeed<unknown>(dialect.boolean(field))
        : Predicate.isObject(field)
          ? Effect.orDie(encodeJson(field))
          : Effect.succeed<unknown>(field),
    { concurrency: 1 }
  );

  const columns = Array.map(fields, ([name]) => dialect.quote(name));
  const updates = Array.filterMap(fields, ([name]) =>
    name === "id"
      ? Result.failVoid
      : Result.succeed(`${dialect.quote(name)} = excluded.${dialect.quote(name)}`)
  );
  const placeholders = Array.map(fields, (_, index) => dialect.placeholder(index + 1));
  const conflict = Array.isReadonlyArrayNonEmpty(updates)
    ? `DO UPDATE SET ${updates.join(", ")}`
    : "DO NOTHING";
  return {
    text: `INSERT INTO ${dialect.quote(table)} (${columns.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (${dialect.quote("id")}) ${conflict}`,
    params,
  };
});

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
 * With `options.client`, the handler sends the command through an Alchemy
 * aggregate's client instead and writes the rows of the state it leaves, in
 * one `Transaction.atomically`. The client decides as before, since a rooted
 * aggregate made from an Alchemy one decides with Alchemy's `predict`. A
 * command for another instance than the mutation names is refused.
 *
 * Throws when a command schema has no `_tag` literal, or `options.client` no
 * `keyOf`.
 */
export function make<
  Root extends Type.Any,
  Members extends Type.Any,
  Id extends string,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  HR,
  SR,
>(
  aggregate: Aggregate.Rooted<Root, Members, Id, Event, Command, Rejection>,
  options: HostedOptions<Command, NoInfer<Type.Instance<Members>>, HR, SR>
): Commands<Root["name"], Id, Command, HR | SR | Transaction.Transaction>;
export function make<
  Root extends Type.Any,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
>(
  aggregate: Aggregate.Rooted<Root, Members, Id, Event, Command, Rejection>,
  options: Options
): Commands<Root["name"], Id, Command>;
export function make<
  Root extends Type.Any,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
>(
  aggregate: Aggregate.Rooted<Root, Members, Id, Event, Command, Rejection>,
  options: Options | HostedOptions<Command, Type.Instance<Members>, never, never>
): Commands<Root["name"], Id, Command, unknown> {
  const { collections } = options;
  const commit = options.commit ?? Aggregate.currentCommit;
  const id: Schema.Codec<Id, string> = aggregate.id;
  const entries = Array.map(aggregate.commands, (schema) => {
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
        Predicate.hasProperty(row, "type") && row.type === type.name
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

  /** Runs one command, and gives the instance it left, if any. */
  const run: (
    decodedId: Id,
    encodedId: string,
    command: Command
  ) => Effect.Effect<
    Option.Option<Type.Instance<Members>>,
    Rejection | Aggregate.Tagged,
    Services<Root["name"]> | Transaction.InTransaction
  > = Option.match("client" in options ? Option.some(options.client) : Option.none(), {
    onNone: () => (decodedId: Id, _encodedId: string, command: Command) =>
      Effect.map(Aggregate.execute(aggregate, decodedId, command), ({ state }) =>
        Option.some(state)
      ),
    onSome: (client) => {
      const { keyOf } = client.definition;
      if (!Predicate.isFunction(keyOf)) {
        throw new globalThis.Error(`legation-domain: ${aggregate.name}'s client has no keyOf`);
      }
      // What the client needs is erased here: the overload asks the handlers' `services` for it.
      const connected: Effect.Effect<Client<Command, Type.Instance<Members>, never>> = client;

      return Effect.fnUntraced(
        function* (decodedId: Id, encodedId: string, command: Command) {
          // The mutation's rows are `encodedId`'s, so its command may change no other instance.
          if (!Equal.equals(keyOf(command), decodedId)) {
            return yield* new MutationRejected({ reason: "InvalidId" });
          }
          const { get, send } = yield* connected;
          yield* send(command);

          return yield* get(encodedId);
        },
        Effect.catchDefect((defect) =>
          isRefusal(defect) ? Effect.fail(defect) : Effect.die(defect)
        )
      );
    },
  });

  /** Runs `args`' command in `Transaction.atomically` on the push's services. */
  const execute = (
    services: (context: Backend.SyncContext) => Context.Context<unknown>,
    args: Args<Command>,
    context: Backend.SyncContext
  ) =>
    Effect.gen(function* () {
      const { command, id: encodedId } = args;
      const decodedId = yield* decodeId(encodedId).pipe(
        Effect.mapError((cause) => new MutationRejected({ reason: "InvalidId", cause }))
      );
      return yield* Transaction.atomically(run(decodedId, encodedId, command)).pipe(
        Effect.provideContext(services(context)),
        Effect.mapError((error) =>
          transient(error)
            ? new BackendError({
                message: `${aggregate.name} could not execute ${command._tag}`,
                cause: error,
              })
            : Schema.is(MutationRejected)(error)
              ? error
              : new MutationRejected({
                  reason:
                    Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
                      ? error._tag
                      : "Rejected",
                  cause: error,
                })
        )
      );
    });

  const handler =
    (services: (context: Backend.SyncContext) => Context.Context<unknown>) =>
    (args: Args<Command>, writer: MemoryBackend.BackendWriter, context: Backend.SyncContext) =>
      Effect.flatMap(
        execute(services, args, context),
        Option.match({
          onNone: () => Effect.void,
          onSome: (state) => writeRows(writer, args.id, state),
        })
      );

  const sqlHandler =
    (
      services: (context: Backend.SyncContext) => Context.Context<unknown>,
      rowOptions: SqlRowOptions
    ) =>
    (args: Args<Command>, tx: SqlBackend.SqlExecutor, context: Backend.SyncContext) =>
      Effect.gen(function* () {
        const { dialect } = rowOptions;
        const state = yield* execute(services, args, context);
        const rows = yield* Option.match(state, {
          onNone: () => Effect.succeed([]),
          onSome: (instance) => collections.rowsOf(args.id, instance),
        });
        yield* Effect.forEach(
          rows,
          (row) =>
            Effect.flatMap(
              upsert(dialect, rowOptions.tables?.[row.collection] ?? row.collection, row),
              tx.run
            ),
          { concurrency: 1, discard: true }
        );

        return Array.map(rows, (row): Backend.ChangeHint => ({
          collection: row.collection,
          ids: [Collection.RowId.make(row.id)],
          values: [{ id: Collection.RowId.make(row.id), value: row.value }],
        }));
      });

  return {
    name: aggregate.name,
    mutators: Array.map(entries, (entry) => entry.service.definition),
    issue: (instance, command) => {
      const entry = Array.findFirst(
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
      Array.map(entries, (entry) => ({ mutator: entry.service.definition, local }))
    ),
    handlers: (services) =>
      Record.fromEntries(
        Array.map(entries, (entry) => [
          entry.name,
          ((args, writer, context) =>
            Schema.decodeUnknownEffect(entry.args)(args).pipe(
              Effect.mapError((cause) => new MutationRejected({ reason: "InvalidArgs", cause })),
              Effect.flatMap((decoded) => handler(services)(decoded, writer, context))
            )) satisfies MemoryBackend.BackendHandler,
        ])
      ),
    sqlHandlers: (services, rowOptions) =>
      Record.fromEntries(
        Array.map(entries, (entry) => [
          entry.name,
          ((args, tx, context) =>
            Schema.decodeUnknownEffect(entry.args)(args).pipe(
              Effect.mapError((cause) => new MutationRejected({ reason: "InvalidArgs", cause })),
              Effect.flatMap((decoded) => sqlHandler(services, rowOptions)(decoded, tx, context))
            )) satisfies SqlBackend.SqlHandler,
        ])
      ),
  };
}
