---
title: Commands.ts
nav_order: 4
parent: Modules
---

## Commands.ts overview

Commands

A rooted aggregate's commands as named legation mutations, one per command
(`<aggregate>/<command tag>`), whose args are the instance's encoded id and
the command's JSON form. The client body decides the command offline with
`Aggregate.decide` against the instance its replica holds and writes the
accepted state's rows; the server handler executes it against the
aggregate's repository, in a transaction of its own, and writes the rows
the backend syncs. The server is the authority: a client whose decision
differs is rebased onto the server's rows on its next pull.

---

## Exports Grouped by Category

- [utils](#utils)
  - [Args (interface)](#args-interface)
  - [Commands (interface)](#commands-interface)
  - [Options (interface)](#options-interface)
  - [Services (type alias)](#services-type-alias)
  - [make](#make)

---

# utils

## Args (interface)

The args of a command's mutation: the instance's encoded id and the command.

**Signature**

```ts
export interface Args<C> {
  readonly id: string;
  readonly command: C;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Commands.ts#L43)

## Commands (interface)

A rooted aggregate's commands as mutations, as `make` derives them.

**Signature**

```ts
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
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Commands.ts#L55)

## Options (interface)

The options of `make`.

**Signature**

```ts
export interface Options {
  /** The collections the aggregate's instances are synced in. */
  readonly collections: Collections;
  /**
   * The commit a client decides a command with: `Aggregate.currentCommit` by
   * default. A tenant-scoped app passes one carrying the client's tenant.
   */
  readonly commit?: Effect.Effect<Aggregate.Commit>;
}
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Commands.ts#L74)

## Services (type alias)

The services the server handlers of aggregate `Name` execute its commands with.

**Signature**

```ts
type Services<Name extends string> =
  | Repository.For<Name>
  | OutboxModule.Outbox
  | Transaction.Transaction;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Commands.ts#L49)

## make

Derive the mutations of `aggregate`'s commands.

The client body reads the instance from the replica (its row in its own
instance type's collection, the one that holds all its synced fields),
decides with `Aggregate.decide` and writes the accepted state's rows; with
no such row it decides as for a new instance. A rejection
writes nothing: the mutation is still pushed, and the server's verdict
stands. An instance whose type has a sensitive field is not decided on the
client, since its rows lack that field (`FIELD-003`); its command waits for
the server.

The server handler decodes the args, runs `Aggregate.execute` inside
`Transaction.atomically` and writes the executed state's rows through the
backend's writer. A rejection, including `AggregateNotFound`,
`CrossTenantAccess` and `InstanceArchived`, is a `MutationRejected` with the
rejection's tag as its reason, so the client drops its optimistic rows on
the next pull; a `VersionConflict` or `TransientFailure` is a
`BackendError`, which aborts the push for the client to retry. The handler
reads nothing through the writer, so a backend never re-runs it for a read
that changed.

Throws when a command schema has no `_tag` literal.

**Signature**

```ts
declare const make: <
  Root extends Type.Any,
  Members extends Type.Any,
  Id,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
>(
  aggregate: Aggregate.Rooted<Root, Members, Id, Event, Command, Rejection>,
  options: Options
) => Commands<Root["name"], Id, Command>;
```

[Source](https://github.com/thomasfosterau/legation/blob/trunk/packages/domain/src/Commands.ts#L137)
