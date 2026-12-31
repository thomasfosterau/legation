/**
 * A model-based convergence harness for an app's mutations: N clients over one
 * server in one process, driven by generated command lists, with the engine's
 * convergence invariants checked after every run.
 */
import * as Arbitrary from "effect/Arbitrary";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { Client, ClientStore, Problems, Query, Transport } from "../index.js";
import type { Authorization, Mutation, Node } from "../index.js";
import type { ClientEngine, Subset } from "../internal.js";

/** One step of a {@link Scenario}, as data, so a failure prints the shrunk list. */
export type Command =
  | {
      readonly _tag: "Mutate";
      readonly client: number;
      readonly mutator: string;
      readonly args: unknown;
    }
  | { readonly _tag: "Push"; readonly client: number }
  | { readonly _tag: "Pull"; readonly client: number }
  | { readonly _tag: "Offline"; readonly client: number }
  | { readonly _tag: "Online"; readonly client: number }
  | { readonly _tag: "Restart"; readonly client: number };

/** A generated run: how many clients, and the steps they take in order. */
export interface Scenario {
  readonly clients: number;
  readonly steps: ReadonlyArray<Command>;
}

/** Generated args for one mutation: for every client, or per client. */
export type ArgsFor =
  | Arbitrary.Arbitrary<unknown>
  | ((client: number) => Arbitrary.Arbitrary<unknown>);

/**
 * The app under test. Each run builds a fresh `server`, so runs are independent;
 * each client subscribes to its `subscriptions` and presents its `credentials`.
 */
export interface App<Graph extends Node.NodeRegistry, M extends Client.Mutations, E, R> {
  readonly nodes: Graph;
  /**
   * The mutations clients run, as `Client.make` takes them: a registry, or
   * `Mutation.Service` classes, whose layers are then required where a run is.
   */
  readonly mutations: M;
  /** The mutations scenarios issue, by name. Defaults to every one. */
  readonly issue?: ReadonlyArray<string>;
  /** Build the server a run's clients share, its backend fresh. */
  readonly server: Effect.Effect<{ readonly handler: Transport.ServerHandler }, E, R | Scope.Scope>;
  /** The reads client `index` holds. Each read's root window is compared after a run. */
  readonly subscriptions: (client: number) => ReadonlyArray<Query.Read>;
  /**
   * The credentials client `index` presents. Absent, every client is anonymous;
   * a server that resolves identity from the client group can bind
   * {@link clientGroupId} instead.
   */
  readonly credentials?: (client: number) => Option.Option<Authorization.RequestCredentials>;
  /**
   * Args for a mutation, by its name, in place of the ones its args schema derives,
   * or a function of the client issuing it: narrow ids to a few values so clients
   * write the same rows, or name the client's own user.
   */
  readonly args?: { readonly [mutation: string]: ArgsFor };
}

/** How big a generated {@link Scenario} may be. */
export interface CommandsOptions {
  /** Clients in each run. Defaults to 2. */
  readonly clients?: number;
  /** The most steps in one run. Defaults to 40. */
  readonly maxSteps?: number;
}

/** The client id simulated client `index` runs under, the same across restarts. */
export const clientId = (index: number): string => `simulated-${index}`;

/** The client group simulated client `index` syncs in, for a server that binds groups to users. */
export const clientGroupId = (index: number): Client.ClientGroupId =>
  Client.ClientGroupId.make(`simulated-group-${index}`);

/**
 * An invariant a run broke. `step` is the index of the step that broke it, or the
 * scenario's length for the invariants checked once every client is online and drained.
 */
export class Violation extends Schema.TaggedError<Violation, { readonly brand: unique symbol }>()(
  "Violation",
  {
    invariant: Schema.Literals(["Converged", "Drained", "Replayable", "Covered"]),
    step: Schema.Int,
    client: Schema.Int,
    detail: Schema.String,
  }
) {
  override get message(): string {
    return `${this.invariant} broken at step ${this.step}, client ${this.client}: ${this.detail}`;
  }
}

/** A {@link check} that found a failing scenario, with its shrunk steps and replay token. */
export class SimulationFailed extends Schema.TaggedError<
  SimulationFailed,
  { readonly brand: unique symbol }
>()("SimulationFailed", {
  report: Schema.String,
  scenario: Schema.optional(Schema.Unknown),
  violation: Schema.optional(Schema.Unknown),
  replay: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.report;
  }
}

/** The steps that take no args, generated with a client index. */
const plainSteps = ["Push", "Pull", "Offline", "Online", "Restart"] as const;

/** A client index below `clients`. */
const clientIndex = (clients: number): Arbitrary.Arbitrary<number> =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: clients - 1 })));

/** The definitions of `mutations`, from a registry or from classes. */
const definitions = (mutations: Client.Mutations): ReadonlyArray<Mutation.AnyMutator> =>
  Predicate.hasProperty(mutations, "mutators")
    ? Array.fromIterable(mutations.mutators.values())
    : Array.map(mutations, (mutation) => mutation.definition);

/** The args `given` generates for `client`, or the args schema's own. */
const argsOf = (
  definition: Mutation.AnyMutator,
  client: number,
  given?: ArgsFor
): Arbitrary.Arbitrary<unknown> =>
  given === undefined
    ? Arbitrary.schema(definition.args)
    : Arbitrary.isArbitrary(given)
      ? given
      : given(client);

/**
 * Generate {@link Scenario}s for `app`: mutations with args from their schemas
 * (or `app.args`), interleaved with pushes, pulls, connectivity changes and
 * restarts, on `clients` clients. Mutations are drawn as often as all the
 * other steps together. Shrinking drops steps and simplifies args.
 */
export const commands = <Graph extends Node.NodeRegistry, M extends Client.Mutations, E, R>(
  app: App<Graph, M, E, R>,
  options?: CommandsOptions
): Arbitrary.Arbitrary<Scenario> => {
  const clients = options?.clients ?? 2;
  const issued = Array.filter(
    definitions(app.mutations),
    (definition) => app.issue === undefined || app.issue.includes(definition.name)
  );
  // One record of args per client, built once: `flatMap` reruns its callback while shrinking.
  const byClient = Array.makeBy(clients, (client) =>
    Record.fromEntries(
      Array.map(issued, (definition) => [
        definition.name,
        argsOf(definition, client, app.args?.[definition.name]),
      ])
    )
  );
  const mutate = Arbitrary.flatMap(
    Arbitrary.all([
      clientIndex(clients),
      Arbitrary.schema(Schema.Literals(Array.map(issued, (definition) => definition.name))),
    ]),
    ([client, mutator]) =>
      Arbitrary.map(
        Option.getOrElse(Option.flatMap(Array.get(byClient, client), Record.get(mutator)), () =>
          Arbitrary.Constant(undefined)
        ),
        (args): Command => ({ _tag: "Mutate", client, mutator, args })
      )
  );
  const plain = Arbitrary.map(
    Arbitrary.all([clientIndex(clients), Arbitrary.schema(Schema.Literals(plainSteps))]),
    ([client, tag]): Command => ({ _tag: tag, client })
  );
  const step = Arbitrary.flatMap(Arbitrary.schema(Schema.Boolean), (isMutation) =>
    isMutation ? mutate : plain
  );
  return Arbitrary.map(
    Arbitrary.array(step, { maxLength: options?.maxSteps ?? 40 }),
    (steps): Scenario => ({ clients, steps })
  );
};

/** An open engine and the scope that closes it. */
interface Opened {
  readonly engine: ClientEngine.ClientEngine;
  readonly scope: Scope.Closeable;
}

/** One simulated client: its store and identity outlive a restart, its engine does not. */
interface Simulated {
  readonly index: number;
  readonly groupId: Client.ClientGroupId;
  readonly store: ClientStore.ClientStore;
  readonly transport: Transport.InMemoryTransport;
  readonly opened: Ref.Ref<Opened>;
}

/** A row as compared: its id and stored value. */
interface Row {
  readonly id: string;
  readonly value: unknown;
}

/** Rows sorted by id, as the comparison needs them. */
const byId = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> =>
  Array.sort(
    rows,
    Order.mapInput(Order.String, (row: Row) => row.id)
  );

/** The ids `ours` and `theirs` disagree on: missing from ours, extra in ours, or valued differently. */
const differences = (ours: ReadonlyArray<Row>, theirs: ReadonlyArray<Row>): string => {
  const has = (rows: ReadonlyArray<Row>, id: string) => Array.some(rows, (row) => row.id === id);
  const parts: ReadonlyArray<readonly [string, ReadonlyArray<Row>]> = [
    ["missing", Array.filter(theirs, (row) => !has(ours, row.id))],
    ["extra", Array.filter(ours, (row) => !has(theirs, row.id))],
    [
      "different",
      Array.filter(ours, (row) =>
        Array.some(theirs, (other) => other.id === row.id && !Equal.equals(other.value, row.value))
      ),
    ],
  ];
  return Array.flatMap(parts, ([label, rows]) =>
    Array.isReadonlyArrayNonEmpty(rows)
      ? [`${label} [${Array.map(rows, (row) => row.id).join(", ")}]`]
      : []
  ).join(", ");
};

/** A client's current engine. */
const engineOf = (client: Simulated) =>
  Effect.map(Ref.get(client.opened), (opened) => opened.engine);

/** Run one of a client's sync calls, ignoring its failure: an offline client's push fails. */
const syncing = <E>(
  client: Simulated,
  call: (engine: ClientEngine.ClientEngine) => Effect.Effect<unknown, E>
): Effect.Effect<void> => Effect.ignore(Effect.flatMap(engineOf(client), call));

/** How many mutations a client's journal holds. */
const pendingOf = (client: Simulated): Effect.Effect<number> =>
  Effect.map(Effect.orDie(client.store.pendingMutations), (entries) => entries.length);

/** Every client pushes, then every client pulls; the mutations still journaled after. */
const round = (clients: ReadonlyArray<Simulated>): Effect.Effect<number> =>
  Effect.forEach(clients, (client) => syncing(client, (engine) => engine.push), {
    concurrency: 1,
    discard: true,
  }).pipe(
    Effect.andThen(
      Effect.forEach(clients, (client) => syncing(client, (engine) => engine.pull), {
        concurrency: 1,
        discard: true,
      })
    ),
    Effect.andThen(Effect.forEach(clients, pendingOf, { concurrency: 1 })),
    Effect.map(Array.reduce(0, (total, left) => total + left))
  );

/** Sync rounds until no journal holds anything, at most `rounds` of them. */
const settle = (clients: ReadonlyArray<Simulated>, rounds: number): Effect.Effect<void> =>
  Effect.flatMap(round(clients), (left) =>
    left > 0 && rounds > 1 ? settle(clients, rounds - 1) : Effect.void
  );

/** The invariant a reported problem breaks, if it is one the harness checks. */
const invariantOf = (problem: Problems.Any): Option.Option<"Replayable" | "Covered"> =>
  Predicate.isTagged(problem, "UncoveredWrite")
    ? Option.some("Covered")
    : Predicate.isTagged(problem, "HandlerNotReplayable")
      ? Option.some("Replayable")
      : Option.none();

/** A problem reported while the run was at `step`. */
interface Reported {
  readonly step: number;
  readonly problem: Problems.Any;
}

/** Fail with the first problem reported at or after `step` that breaks an invariant. */
const problemsSince = (
  reported: ReadonlyArray<Reported>,
  scenario: Scenario,
  step: number
): Effect.Effect<void, Violation> =>
  Option.match(
    Array.findFirst(reported, (entry) =>
      entry.step >= step
        ? Option.map(invariantOf(entry.problem), (invariant) => ({ entry, invariant }))
        : Option.none()
    ),
    {
      onNone: () => Effect.void,
      onSome: ({ entry, invariant }) =>
        Effect.fail(
          new Violation({
            invariant,
            step: entry.step,
            client: Option.match(Array.get(scenario.steps, entry.step), {
              onNone: () => -1,
              onSome: (command) => command.client,
            }),
            detail: entry.problem.message,
          })
        ),
    }
  );

/**
 * Run one {@link Scenario} against `app` and check its invariants:
 *
 * - **Replayable** and **Covered**: no step reported `HandlerNotReplayable` or
 *   `UncoveredWrite` (`Problems`).
 * - **Drained**: once every client is back online and has pushed and pulled until
 *   nothing changes, every journal is empty.
 * - **Converged**: then every client's rows for each of its reads equal what a
 *   fresh client in its group, with its credentials, pulls from the server. A
 *   permanently rejected mutation's optimistic effect would show here.
 *
 * Clients sync only at `Push` and `Pull` steps (their sync loops are off) and
 * never sleep, so a run is deterministic. Fails with the first {@link Violation}.
 */
export const run = <Graph extends Node.NodeRegistry, const M extends Client.Mutations, E, R>(
  scenario: Scenario,
  app: App<Graph, M, E, R>
): Effect.Effect<void, Violation | E, Exclude<R, Scope.Scope> | Client.MutationsContext<M>> => {
  const reported: Array<Reported> = [];
  const position = { step: 0 };
  const sink = (problem: Problems.Any) => {
    reported.push({ step: position.step, problem });
  };
  const credentialsOf = (index: number) =>
    app.credentials?.(index) ?? Option.none<Authorization.RequestCredentials>();
  const reads = (index: number): ReadonlyArray<Subset.Subset> =>
    Array.map(app.subscriptions(index), (read) => Query.plan(app.nodes, read).root);

  const body = Effect.fnUntraced(function* () {
    const server = yield* app.server;
    const scope = yield* Effect.scope;

    const open = Effect.fnUntraced(function* (
      index: number,
      id: string,
      groupId: Client.ClientGroupId,
      store: ClientStore.ClientStore,
      transport: Transport.ClientTransport
    ) {
      const own = yield* Scope.fork(scope);
      const made = yield* Client.make({
        nodes: app.nodes,
        mutations: app.mutations,
        clientId: id,
        clientGroupId: groupId,
        store,
        transport,
        sync: false,
      }).pipe(Scope.provide(own));
      yield* Effect.forEach(reads(index), made.engine.subscribe, { concurrency: 1, discard: true });

      const opened: Opened = { engine: made.engine, scope: own };
      return opened;
    });

    const simulate = Effect.fnUntraced(function* (index: number) {
      const groupId = clientGroupId(index);
      const store = yield* ClientStore.makeMemory;
      const transport = yield* Transport.makeInMemory(server.handler, groupId, {
        credentials: credentialsOf(index),
      });
      const opened = yield* Ref.make(
        yield* open(index, clientId(index), groupId, store, transport)
      );

      const simulated: Simulated = { index, groupId, store, transport, opened };
      return simulated;
    });
    const clients = yield* Effect.forEach(
      Array.makeBy(scenario.clients, (index) => index),
      simulate,
      {
        concurrency: 1,
      }
    );

    const restart = Effect.fnUntraced(function* (client: Simulated) {
      yield* Scope.close((yield* Ref.get(client.opened)).scope, Exit.void);
      const next = yield* open(
        client.index,
        clientId(client.index),
        client.groupId,
        client.store,
        client.transport
      );
      yield* Ref.set(client.opened, next);
    });

    const apply = (command: Command, client: Simulated) =>
      Match.value(command).pipe(
        Match.tagsExhaustive({
          Mutate: (mutate) =>
            syncing(client, (engine) => engine.mutate(mutate.mutator, mutate.args)),
          Push: () => syncing(client, (engine) => engine.push),
          Pull: () => syncing(client, (engine) => engine.pull),
          Offline: () => client.transport.setOnline(false),
          Online: () => client.transport.setOnline(true),
          Restart: () => restart(client),
        })
      );

    yield* Effect.forEach(
      scenario.steps,
      (command, index) =>
        Effect.suspend(() => {
          position.step = index;
          return Option.match(Array.get(clients, command.client), {
            onNone: () => Effect.void,
            onSome: (client) => apply(command, client),
          });
        }).pipe(Effect.andThen(Effect.suspend(() => problemsSince(reported, scenario, index)))),
      { concurrency: 1, discard: true }
    );

    // Quiescence: everyone online, then push and pull until no journal holds anything.
    const end = scenario.steps.length;
    position.step = end;
    yield* Effect.forEach(clients, (client) => client.transport.setOnline(true), {
      concurrency: 1,
      discard: true,
    });
    yield* settle(clients, 2 * scenario.clients + 3);
    yield* Effect.forEach(
      clients,
      (client) =>
        Effect.flatMap(pendingOf(client), (left) =>
          left > 0
            ? Effect.fail(
                new Violation({
                  invariant: "Drained",
                  step: end,
                  client: client.index,
                  detail: `${left} mutation(s) still journaled after every client synced`,
                })
              )
            : Effect.void
        ),
      { concurrency: 1, discard: true }
    );
    yield* Effect.suspend(() => problemsSince(reported, scenario, end));

    // Convergence: each client's rows equal a fresh client's in the same group, under the same credentials.
    const converged = Effect.fnUntraced(function* (client: Simulated) {
      const engine = yield* engineOf(client);
      const oracle = yield* open(
        client.index,
        `simulated-oracle-${client.index}`,
        client.groupId,
        yield* ClientStore.makeMemory,
        yield* Transport.makeInMemory(server.handler, client.groupId, {
          credentials: credentialsOf(client.index),
        })
      );
      yield* Effect.orDie(oracle.engine.pull);
      yield* Effect.forEach(
        reads(client.index),
        Effect.fnUntraced(function* (subset) {
          const ours = byId(yield* Effect.orDie(engine.query(subset)));
          const theirs = byId(yield* Effect.orDie(oracle.engine.query(subset)));
          yield* Equal.equals(ours, theirs)
            ? Effect.void
            : Effect.fail(
                new Violation({
                  invariant: "Converged",
                  step: end,
                  client: client.index,
                  detail: `rows of "${subset.collection}" differ from the server's: ${differences(ours, theirs)}`,
                })
              );
        }),
        { concurrency: 1, discard: true }
      );
      yield* Scope.close(oracle.scope, Exit.void);
    });
    yield* Effect.forEach(clients, converged, { concurrency: 1, discard: true });
  });

  return Effect.scoped(body()).pipe(Effect.provideService(Problems.Problems, sink));
};

/** Options for {@link check}: the scenario's size and the property check's. */
export interface CheckOptions extends CommandsOptions, Arbitrary.CheckOptions {}

/** The steps of a scenario, one JSON line each. */
const encodeStep = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The report of a falsified check: the violation, the shrunk steps and the replay token. */
const falsified = (result: Arbitrary.Falsified<Scenario, unknown>): SimulationFailed => {
  const error = Predicate.isTagged(result.failure, "PropertyError")
    ? Option.some(result.failure.error)
    : Option.none();
  const steps = Array.map(
    result.shrunkInput.steps,
    (step, index) => `  ${index}: ${encodeStep(step)}`
  );
  return new SimulationFailed({
    report: [
      `Simulation failed: ${Option.match(error, { onNone: () => "returned false", onSome: String })}`,
      `Shrunk scenario (${result.shrunkInput.clients} clients, ${steps.length} steps):`,
      ...steps,
      `Replay: ${result.replay}`,
    ].join("\n"),
    scenario: result.shrunkInput,
    violation: Option.getOrUndefined(error),
    replay: result.replay,
  });
};

/**
 * Check `app` over generated scenarios: {@link run} each one, and on the first
 * that breaks an invariant, shrink it and fail with {@link SimulationFailed},
 * whose report names the broken invariant, the shrunk steps and the replay
 * token (pass it back as `replay` to rerun exactly that case).
 */
export const check = <Graph extends Node.NodeRegistry, const M extends Client.Mutations, E, R>(
  app: App<Graph, M, E, R>,
  options?: CheckOptions
): Effect.Effect<void, SimulationFailed, Exclude<R, Scope.Scope> | Client.MutationsContext<M>> =>
  Effect.flatMap(
    Arbitrary.checkEffect(
      commands(app, options),
      (scenario) => Effect.as(run(scenario, app), true),
      options
    ),
    (result) =>
      Match.value(result).pipe(
        Match.tagsExhaustive({
          Passed: () => Effect.void,
          Falsified: (failed) => Effect.fail(falsified(failed)),
          Exhausted: (other) =>
            Effect.fail(
              new SimulationFailed({ report: Arbitrary.formatCheckFailure(other) ?? "Exhausted" })
            ),
          ReplayMismatch: (other) =>
            Effect.fail(
              new SimulationFailed({
                report: Arbitrary.formatCheckFailure(other) ?? "ReplayMismatch",
              })
            ),
        })
      )
  );
