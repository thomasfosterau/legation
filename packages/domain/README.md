# @thomasfosterau/legation-domain

[effect-domain](https://www.npmjs.com/package/@thomasfosterau/effect-domain) for the
[`@thomasfosterau/legation`](../effect) sync engine: the same `decide` runs offline on
the client and again, authoritatively, on the server.

- **`Collections`** — a collection per ontology type, holding its extent: each
  instance has a row in its own type's collection and in each ancestor's. Sensitive
  fields never reach a row. A row carries every locale of its translatable fields,
  and `collections.resolve(row, ["fr-CA", "en"])` serves it in the preferred one
  from the replica, so switching language offline fetches nothing.
- **`Reads`** — a declared `Read` as a legation subset, and as a named query the
  server resolves. Its `Query` filter becomes a `Predicate`, `exists` over a to-one
  relationship or inverse included; a filter with no exact predicate fails with
  `Untranslatable`.
- **`Commands`** — an aggregate's commands as named mutations. The client decides
  each one offline against its replica; the server runs it through
  `Aggregate.execute` in one effect-domain transaction, and a rejection becomes
  `MutationRejected`, so the client rebases onto the server's rows.

## Usage

```ts
const collections = Collections.make(ontology);
const works = Commands.make(Works, { collections });
const published = Reads.named(collections, PublishedWorks);

// Server: the application's Transaction, Outbox and repositories per request.
const backend = yield * MemoryBackend.make(works.handlers(() => services));
const server = yield * Server.make({ backend, auth, queries: Query.resolver([published]) });

// Client
const { client } =
  yield *
  Client.make({
    nodes: collections.nodes,
    mutations: works.registry,
    queries: Query.registry([published]),
    clientGroupId,
    transport,
  });
yield * client.mutate(works.issue("w-1", new Retitle({ title: "Engines" })));
```

On the SQL backend, give the domain services the backend's own `SqlClient` and use
`sqlHandlers`: each command's transaction is a savepoint of the push's, and its rows
are upserted into the collections' tables on the same connection, so the domain write,
the rows and the mutation-id ledger commit together, and a replayed push is skipped.

```ts
const services = Layer.mergeAll(
  SqlTransaction.layer,
  SqlOutbox.layer(),
  SqlRepository.layer(Works, { table: "works" })
); // over the SqlClient the executor wraps
const backend = SqlBackend.make({
  executor, // an SqlExecutor over that SqlClient
  tables: { Work: { table: "Work" }, Note: { table: "Note" } },
  mutators: works.registry.mutators,
  handlers: works.sqlHandlers(() => context, { dialect: Sql.sqlite }),
});
```

## Alchemy Domain aggregates

An aggregate declared with [`@alchemy.run/domain`](https://www.npmjs.com/package/@alchemy.run/domain)
and hosted by effect-domain's `DomainPlatform` (0.3 or later) takes its commands through its own
client. Pass the aggregate as `client`:

```ts
const Works = DomainOntology.aggregate(WorkAggregate, { partition });
const works = Commands.make(Works, { collections, client: WorkAggregate });
```

The server then sends each command through that client, so the views and policies of its model
run and commit with it, and writes the rows of the state they leave. The services it is given are
the model's layer and the platform's `Transaction`. Clients still decide offline, with Alchemy's
own `predict`. A mutation whose command names another instance than its `id` is rejected with
`InvalidId`.

## Limits

- Only the command's own instance has its rows written. One that a policy changes instead
  reaches no replica until a command on it runs.
- With `handlers` and the memory backend, a push is not one transaction across
  effect-domain and legation: each mutation commits on its own, then its rows are
  written. `sqlHandlers` closes that on the SQL backend (below).
- On the client, a named query whose `exists` nests in another also syncs the outer rows
  that only the inner test rules out.
- Rows hold each declared field in its base locale, which is what filters test; the
  other locales are in the row's `localisation`, served with `collections.resolve`.
  Rows hold no open statements.

Peers: `@thomasfosterau/effect-domain ^0.2.0 || ^0.3.0`, `@thomasfosterau/effect-ext >=0.6.0 <0.18.0` and
`effect ^4.2.0`. ESM only.

## License

[MIT](LICENSE.md)
