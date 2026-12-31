/**
 * BackendContract
 *
 * The executable specification of the Backend contract (ADR-0009).
 * `verifyBackendContract` drives an implementation through the guarantees
 * documented in Backend.ts — in-order application, idempotent skip, gap
 * rejection, bump-atomic-with-effects (for both a transient failure and a
 * permanent rejection), version-bumping writes, reference subset-evaluation
 * semantics (Subset.apply), and client-group isolation — failing with a
 * ContractViolation naming the broken rule.
 *
 * The backend under test must register the contract mutators (the
 * definitions below; `makeMemoryHandlers` builds the ready-made registration
 * for MemoryBackend-style backends). Verification writes rows into the
 * configured contract collections, so run it against disposable instances.
 *
 * Visibility before the bump (guarantee 1) is not a rule here. The rules make
 * one call at a time, so the harness never observes a backend mid-mutation:
 * that needs a handler parked after its write, which only the backend's own
 * handler can express, and its concurrency differs per backend. Each backend
 * therefore discharges it itself: `MemoryBackend` by its stage (covered by
 * `memory-backend-atomicity.test.ts`, "keeps a handler's writes and its bump
 * invisible until the mutation commits"). `SqlBackend` by its transaction
 * (`sql-backend-visibility.test.ts`: a second connection reads nothing of a
 * parked handler's write or bump). `JsonApiBackend` by the server's
 * all-or-nothing batch (`jsonapi-atomic-contract.test.ts`, "JsonApiBackend
 * visibility before the bump"). A new backend must add its own mid-flight test
 * before it can claim guarantee 1.
 *
 * Serialisability across client groups (guarantee 1) is a rule: rule 11
 * parks a handler after its read, lets another group commit a write to the same
 * row, then resumes the handler and checks that no write was lost. Its handler
 * parks through the {@link ParkGates} service, the one seam a backend's own
 * counter handler needs to expose the read-then-write window. The backend under
 * test provides that service to its handlers, and the harness opens its gates on
 * the same instance. The gate is named by a string in the mutator's args, so the
 * mutation stays serialisable like any other.
 *
 * A backend that caches the rows a listing returns must keep that cache in line
 * with its own writes: rule 12 lists a collection, applies an update and a delete
 * to listed rows through the backend, and checks that `getRows` returns the
 * post-write value and omits the deleted row, without a re-list. It uses
 * the existing `putRow` and `delRow` mutators and the `evaluate` collection.
 *
 * **Types and runtime (ADR-0009's amendment).** A backend whose
 * `applyMutations` is built with `Backend.transaction` gets the ledger's
 * ordering rules by construction: in-order application, idempotent skip and gap
 * rejection (rules 1–3), and the bump travelling with each outcome, a rejection
 * committing no effects (rules 4, 9 and 10). The store keeps one obligation:
 * its `commit` (or `atomically`) must really be atomic and isolated. Types cannot
 * see that, so this suite still runs every rule against every backend, built
 * through the combinator or by hand. Evaluation (rules 6 and 14), row versions,
 * `getRows`, isolation and the rejection list (rules 5, 7, 8, 12 and 13) are
 * behaviour, and stay runtime only.
 *
 * A backend that provides the optional `evaluateMany` must agree with
 * its own `evaluate`: rule 14 asks for rule 6's subsets, the generated corpus
 * included, in one call and checks each list against `evaluate` for that
 * subset. A backend without it passes that rule vacuously. Likewise rule 15
 * for the optional `evaluateCounted`: its entries are `evaluate`'s and
 * its totals are the unwindowed subset's size, and rule 18 for the optional
 * `changeLog`: a write is reported since every position taken before it.
 */

import * as Predicate from "effect/Predicate";
import * as Defined from "./Defined.js";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  type Backend,
  ledgerOf,
  type RejectedMutation,
  type SubsetEntry,
  type SyncContext,
} from "./Backend.js";
import { BackendError, MutationRejected } from "./Errors.js";
import * as FilterCorpus from "./FilterCorpus.js";
import * as MemoryBackend from "./MemoryBackend.js";
import * as Mutator from "./Mutator.js";
import * as RowPredicate from "./Predicate.js";
import * as Ids from "./internal/Ids.js";
import { ClientGroupId, type Mutation, RowId } from "./Protocol.js";
import * as Subset from "./Subset.js";
import * as Json from "./internal/Json.js";
import * as InvalidArgs from "./InvalidArgs.js";
import * as Hash from "./Hash.js";
import * as ClientOwner from "./ClientOwner.js";
import * as UnknownMutator from "./UnknownMutator.js";

/** A backend broke one of the contract's guarantees. */
export class ContractViolation extends Schema.TaggedError<
  ContractViolation,
  { readonly brand: unique symbol }
>()("ContractViolation", {
  rule: Schema.String,
  message: Schema.String,
}) {}

// ─── Park gates (rule 11) ────────────────────────────────────────────────────

/** A gate the harness has opened (see {@link ParkGates}). */
export interface OpenGate {
  /** The name the harness passes in a `contract/count-up` mutation's `gate` arg. */
  readonly name: string;
  /** Completes once a handler has parked at this gate. */
  readonly entered: Effect.Effect<void>;
  /** Lets every handler parked at this gate resume, and any later park pass through. */
  readonly release: Effect.Effect<void>;
}

/**
 * The park gates rule 11 holds a `contract/count-up` handler at, between its read and its write.
 * The backend under test provides this service to its handlers, and `verifyBackendContract`
 * opens gates on the same instance, so the two must share it: {@link layerParkGates} for a backend
 * whose handlers run in the harness's process, or an implementation that reaches the harness from
 * wherever the handlers run (a Worker, a remote room).
 */
export interface ParkGates {
  /**
   * Opens a gate with a fresh name starting with `prefix`, for the life of the scope. Closing the
   * scope closes the gate and releases any handler parked at it.
   */
  readonly open: (prefix: string) => Effect.Effect<OpenGate, never, Scope.Scope>;
  /**
   * The park a `contract/count-up` handler takes between its read and its write. At an open gate it
   * signals that the handler has parked and waits until the harness releases it; at any other name
   * it returns at once. Only a `contract/count-up` handler calls it, so no production handler should.
   */
  readonly park: (gate: string) => Effect.Effect<void>;
}

/** The {@link ParkGates} service. */
export const ParkGates = Context.Service<ParkGates>(
  "@thomasfosterau/legation/BackendContract/ParkGates"
);

/** In-memory {@link ParkGates}: one process's gates, for a backend whose handlers run beside the harness. */
export const makeParkGates: Effect.Effect<ParkGates> = Effect.sync(() => {
  const gates = MutableHashMap.empty<
    string,
    { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >();
  let opened = 0;
  return ParkGates.of({
    open: (prefix) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          opened += 1;
          const name = `${prefix}-${opened}`;
          const gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };

          MutableHashMap.set(gates, name, gate);
          return { name, gate };
        }),
        ({ gate, name }) =>
          Effect.sync(() => MutableHashMap.remove(gates, name)).pipe(
            Effect.andThen(Deferred.succeed(gate.release, undefined))
          )
      ).pipe(
        Effect.map(({ gate, name }): OpenGate => ({
          name,
          entered: Deferred.await(gate.entered),
          release: Deferred.succeed(gate.release, undefined).pipe(Effect.asVoid),
        }))
      ),
    park: (gate) =>
      Effect.suspend(() =>
        Option.match(MutableHashMap.get(gates, gate), {
          onNone: () => Effect.void,
          onSome: (open) =>
            Deferred.succeed(open.entered, undefined).pipe(
              Effect.andThen(Deferred.await(open.release))
            ),
        })
      ),
  });
});

/** A layer of in-memory {@link ParkGates} (see {@link makeParkGates}). */
export const layerParkGates: Layer.Layer<ParkGates> = Layer.effect(ParkGates)(makeParkGates);

// ─── Contract mutators ───────────────────────────────────────────────────────

/** Write one row. */
export const putRow = Mutator.make(
  "contract/put",
  Schema.Struct({ collection: Schema.String, id: RowId, value: Schema.Unknown })
);

/** Delete one row. */
export const delRow = Mutator.make(
  "contract/del",
  Schema.Struct({ collection: Schema.String, id: RowId })
);

/**
 * Fails transiently — probes that a `BackendError` aborts the batch and the
 * mutation-id bump is atomic with effects (no bump on abort).
 */
export const failAlways = Mutator.make("contract/fail", Schema.Struct({}));

/** The reason `rejectAlways` gives for its permanent rejection. */
const rejectReason = "contract/reject always rejects";

/** The counter field the contract's counting mutators write, read off a stored row value. */
const decodeCounter = Schema.decodeUnknownOption(
  Schema.Struct({ n: Schema.optional(Schema.Finite) })
);

/** The `n` a stored row value carries, when it is a counter row. */
const counterOf = (value: Option.Option<{ readonly n?: number | undefined }>) =>
  Option.getOrUndefined(value)?.n;

/**
 * Writes a row and then rejects permanently — probes that a `MutationRejected`
 * bumps the id *without* leaving effects (the staged write must roll back).
 */
export const rejectAlways = Mutator.make(
  "contract/reject",
  Schema.Struct({ collection: Schema.String, id: RowId })
);

/**
 * Writes a row and then fails transiently — probes that a `BackendError` leaves
 * no trace of that write (the row keeps its value and version) and no bump
 * (the client's retry applies the mutation again). `failAlways` writes nothing
 * first, so it does not probe this. A backend that cannot discard a handler's
 * writes on its own failure fails this rule by design: D1 commits each
 * statement separately, so it is not run through this contract. A
 * registered handler that never writes passes this rule vacuously, and the
 * contract cannot detect that: it sees only the failure.
 */
export const writeThenFail = Mutator.make(
  "contract/write-then-fail",
  Schema.Struct({ collection: Schema.String, id: RowId })
);

/**
 * Reads a counter row, parks after the read (see {@link ParkGates}), then writes the
 * counter plus one. Two client groups running it on one row must both count
 * (rule 11). `gate` names a park gate the harness opened, or matches none.
 *
 * A third-party backend registers its handler for this mutator under
 * `BackendContract.countUp.name` (`contract/count-up`), passes `gate` unchanged
 * to `ParkGates.park` between its read and its write, and writes the counter plus
 * one. A handler that omits the park fails rule 11 with "finished without reaching park()".
 */
export const countUp = Mutator.make(
  "contract/count-up",
  Schema.Struct({ collection: Schema.String, id: RowId, gate: Schema.String })
);

/**
 * Ready-made authoritative handlers for MemoryBackend-style registration. The `contract/count-up`
 * handler parks at the {@link ParkGates} in context when they are built.
 */
export const makeMemoryHandlers: Effect.Effect<
  Record<string, MemoryBackend.BackendHandler>,
  never,
  ParkGates
> = Effect.map(ParkGates, (gates) =>
  MemoryBackend.validatedHandlers([
    MemoryBackend.handler(putRow, (args, writer) =>
      writer.put(args.collection, args.id, args.value)
    ),
    MemoryBackend.handler(delRow, (args, writer) => writer.del(args.collection, args.id)),
    MemoryBackend.handler(failAlways, () =>
      Effect.fail(new BackendError({ message: "contract/fail always fails" }))
    ),
    MemoryBackend.handler(rejectAlways, (args, writer) =>
      writer
        .put(args.collection, args.id, { poison: true })
        .pipe(Effect.andThen(Effect.fail(new MutationRejected({ reason: rejectReason }))))
    ),
    MemoryBackend.handler(writeThenFail, (args, writer) =>
      writer
        .put(args.collection, args.id, { n: 99 })
        .pipe(
          Effect.andThen(
            Effect.fail(
              new BackendError({ message: "contract/write-then-fail fails after writing" })
            )
          )
        )
    ),
    MemoryBackend.handler(countUp, (args, writer) =>
      Effect.gen(function* () {
        const current = counterOf(decodeCounter(yield* writer.get(args.collection, args.id)));
        yield* gates.park(args.gate);
        yield* writer.put(args.collection, args.id, { n: (current ?? 0) + 1 });
      })
    ),
  ])
);

// ─── Verification harness ────────────────────────────────────────────────────

/**
 * Waits, while rule 11 holds a parked call, for the peer call the harness started. `peerSettled`
 * reads true once the peer's call has finished. The returned effect must complete once the peer has
 * settled, or once the backend observes the peer blocked on a lock the parked call holds (the peer
 * can then finish only after the parked call is released). It decides on that observed state, never
 * on elapsed time.
 */
export type PeerSettle = (peerSettled: Effect.Effect<boolean>) => Effect.Effect<void>;

/** Options for {@link verifyBackendContract}. */
export interface VerifyOptions {
  /** Base name for the collections written during verification. */
  readonly collection?: string;
  readonly clientGroupId?: ClientGroupId;
  /**
   * How rule 11 waits for the peer while the parked call is held. Absent, the
   * harness gives the peer a bounded number of scheduler turns, which suits a backend
   * whose peer runs at once or waits on a lock. A backend whose peer does real I/O
   * (PostgreSQL) cannot reach the overlap that way, so it observes the peer instead.
   */
  readonly awaitPeer?: PeerSettle | undefined;
  /**
   * The contract client's ledger a restarted run expects: the id the backend reported for it before the
   * restart. Absent, the run is a fresh group and expects 0. The contract fails first when the backend
   * reports another id, naming a forgotten or differing ledger, then numbers its mutations from it.
   */
  readonly restoredLedger?: number | undefined;
  /**
   * The ledger rule 11's peer group expects on a restarted run, as `restoredLedger` is for the
   * contract client. Absent, the peer group is fresh and expects 0.
   */
  readonly restoredPeerLedger?: number | undefined;
}

interface EvalRow {
  readonly rank: number;
  /**
   * A string discriminator rather than a boolean: SQL backends store what
   * their columns can hold, and e.g. SQLite has no boolean type — the
   * contract exercises predicate evaluation, not a value-encoding
   * convention (ADR-0014 keeps values opaque).
   */
  readonly tag: "keep" | "drop";
}

/**
 * What every rule shares: the backend under test, the fixed sync context and
 * client id, the two contract collections, the mutation constructors, and
 * the helpers that turn a backend call into a `ContractViolation`.
 */
interface Harness {
  readonly backend: Backend;
  /** The gates rule 11 opens: the instance the backend's handlers park at. */
  readonly gates: ParkGates;
  readonly context: SyncContext;
  readonly clientId: string;
  /**
   * The contract client's last acknowledged id when the contract begins: 0 on a
   * fresh group, the restored id on a backend restarted over its ledger.
   * Every rule numbers its mutations from here, so expectations are relative to it.
   */
  readonly start: number;
  /** Rule 11's peer group's last acknowledged id when the contract begins. */
  readonly peerStart: number;
  /** The collection the write rules target. */
  readonly rows: string;
  /** The collection rule 6 evaluates subsets over. */
  readonly evalRows: string;
  readonly check: (
    rule: string,
    condition: boolean,
    message: string
  ) => Effect.Effect<void, ContractViolation>;
  /** Run backend calls that the contract requires to succeed. */
  readonly expectOk: <A>(
    rule: string,
    effect: Effect.Effect<A, BackendError>
  ) => Effect.Effect<A, ContractViolation>;
  /** Run backend calls that the contract requires to fail. */
  readonly expectFail: (
    rule: string,
    effect: Effect.Effect<unknown, BackendError>,
    what: string
  ) => Effect.Effect<void, ContractViolation>;
  /**
   * Run a call that must fail because the named contract mutator ran and
   * failed. An unregistered mutator fails the same way, so that failure is
   * reported as a missing registration rather than a pass.
   */
  readonly expectRegisteredFailure: (
    rule: string,
    effect: Effect.Effect<unknown, BackendError>,
    mutator: string,
    exportName: string
  ) => Effect.Effect<void, ContractViolation>;
  /** The contract client's last mutation id in the verification group. */
  readonly lastIdOf: (rule: string) => Effect.Effect<number, ContractViolation>;
  readonly mutation: (mutationId: number, mutator: string, args: unknown) => Mutation;
  readonly put: (mutationId: number, collection: string, id: string, value: unknown) => Mutation;
  readonly reject: (mutationId: number, collection: string, id: string) => Mutation;
  /** The backend's own peer wait for rule 11, when it supplies one. */
  readonly awaitPeer: Option.Option<PeerSettle>;
}

/**
 * True when a failed call shows `mutator` is not registered. The
 * `UnknownMutator` tag identifies it; the exact message `UnknownMutator.make`
 * writes is a fallback for a third-party backend that does not use it yet, so a
 * registered handler whose own error merely mentions "Unknown mutator" still counts.
 */
const isUnregisteredFailure = (error: BackendError, mutator: string): boolean =>
  UnknownMutator.isError(error) || error.message === `Unknown mutator: ${mutator}`;

/** The client id every contract mutation is sent under. */
const CONTRACT_CLIENT = "contract-client";

/** The client group the contract runs in when {@link VerifyOptions.clientGroupId} is absent. */
const CONTRACT_GROUP = ClientGroupId.make("__contract-group");

/** The row ids the contract names, as literals. */
const rowIds = (...ids: ReadonlyArray<string>): ReadonlyArray<RowId> => ids.map(Ids.rowId);

/**
 * The rule that checks, before any other rule runs, that the backend reports the
 * ledger the run expects.
 */
const restoredLedgerRule = "reports the ledger the run expects";

/**
 * The message for a backend whose ledger for `clientId` in the named group is not the one the run
 * expects. A fresh group must report 0. A restored group that reports 0 has forgotten its ledger.
 */
const ledgerMismatch = (
  group: string,
  clientId: string,
  expected: number,
  reported: number
): string => {
  const ledger = `lastMutationIds["${clientId}"]`;
  if (expected === 0) {
    return `A fresh ${group} must report ${ledger} = 0, got ${reported}`;
  }
  if (reported === 0) {
    return `Expected the restored ${group} ${ledger} = ${expected}, got 0: the backend forgot its ledger on restart`;
  }
  return `Expected the restored ${group} ${ledger} = ${expected}, got ${reported}: the restored ledger differs`;
};

const violation = (rule: string, message: string) => new ContractViolation({ rule, message });

const harnessCheck: Harness["check"] = (rule, condition, message) =>
  condition ? Effect.void : Effect.fail(violation(rule, message));

const harnessExpectOk: Harness["expectOk"] = (rule, effect) =>
  effect.pipe(
    Effect.mapError((error) => violation(rule, `Backend failed unexpectedly: ${error.message}`))
  );

const harnessExpectFail: Harness["expectFail"] = (rule, effect, what) =>
  Effect.exit(effect).pipe(
    Effect.flatMap((exit) => harnessCheck(rule, Exit.isFailure(exit), `Expected failure: ${what}`))
  );

const harnessExpectRegisteredFailure: Harness["expectRegisteredFailure"] = (
  rule,
  effect,
  mutator,
  exportName
) =>
  Effect.exit(effect).pipe(
    Effect.flatMap((exit) => {
      const failure = Exit.findErrorOption(exit);
      if (Option.isNone(failure)) {
        return harnessCheck(rule, false, `Expected failure: the ${mutator} mutator`);
      }
      return harnessCheck(
        rule,
        !isUnregisteredFailure(failure.value, mutator),
        `${mutator} is not registered: register BackendContract.${exportName}`
      );
    })
  );

const makeHarness = (
  backend: Backend,
  gates: ParkGates,
  options: VerifyOptions,
  start: number,
  peerStart: number
): Harness => {
  const rows = options.collection ?? "__contract";
  const context: SyncContext = { clientGroupId: options.clientGroupId ?? CONTRACT_GROUP };
  const clientId = CONTRACT_CLIENT;

  const mutation: Harness["mutation"] = (mutationId, mutator, args) => ({
    clientId,
    mutationId: Ids.mutationId(mutationId),
    mutator,
    args,
    createdAt: DateTime.toEpochMillis(DateTime.nowUnsafe()),
  });

  return {
    backend,
    gates,
    context,
    clientId,
    start,
    peerStart,
    rows,
    evalRows: `${rows}_eval`,
    check: harnessCheck,
    expectOk: harnessExpectOk,
    expectFail: harnessExpectFail,
    expectRegisteredFailure: harnessExpectRegisteredFailure,
    lastIdOf: (rule) =>
      harnessExpectOk(rule, backend.lastMutationIds(context)).pipe(
        Effect.map((ids) => ids[clientId] ?? 0)
      ),
    mutation,
    put: (mutationId, collection, id, value) =>
      mutation(mutationId, putRow.name, { collection, id, value }),
    reject: (mutationId, collection, id) =>
      mutation(mutationId, rejectAlways.name, { collection, id }),
    awaitPeer: Option.fromUndefinedOr(options.awaitPeer),
  };
};

/** One numbered rule of the contract, run against the shared harness. */
type Rule = (h: Harness) => Effect.Effect<void, ContractViolation>;

// ─── Rules ───────────────────────────────────────────────────────────────────

/** 1. In-order application bumps lastMutationIds and applies effects. */
const rule1InOrderApplication: Rule = Effect.fn("legation/BackendContract.rule1InOrderApplication")(
  function* ({ backend, context, clientId, rows, start, check, expectOk, put }) {
    const rule = "applies mutations in order and bumps lastMutationIds";
    const result = yield* expectOk(
      rule,
      backend.applyMutations(context, [
        put(start + 1, rows, "a", { n: 1 }),
        put(start + 2, rows, "b", { n: 2 }),
      ])
    );
    yield* check(
      rule,
      result.lastMutationIds[clientId] === start + 2,
      `Expected lastMutationIds["${clientId}"] = ${start + 2}, got ${result.lastMutationIds[clientId]}`
    );
    const fetched = yield* expectOk(rule, backend.getRows(context, rows, rowIds("a", "b")));
    yield* check(rule, fetched.length === 2, `Expected 2 rows back, got ${fetched.length}`);
    yield* check(
      rule,
      fetched.every((row) => row.version !== undefined && row.version !== null),
      "Every row must carry a row version"
    );
  }
);

/** 2. Idempotent skip: an already-applied mutation id has no effect. */
const rule2IdempotentSkip: Rule = Effect.fn("legation/BackendContract.rule2IdempotentSkip")(
  function* ({ backend, context, clientId, rows, start, check, expectOk, put }) {
    const rule = "skips already-applied mutation ids (idempotency)";
    const result = yield* expectOk(
      rule,
      backend.applyMutations(context, [put(start + 2, rows, "b", { n: 99 })])
    );
    yield* check(
      rule,
      result.lastMutationIds[clientId] === start + 2,
      `Replaying mutation ${start + 2} must keep lastMutationId at ${start + 2}, got ${result.lastMutationIds[clientId]}`
    );
    const [other] = yield* expectOk(rule, backend.getRows(context, rows, rowIds("b")));
    // Field-level check, not exact value equality: how a backend encodes a
    // row (extra columns, an id echoed into the value) is its own business
    // (ADR-0014 keeps values opaque); the contract only demands the replay
    // did not re-execute.
    yield* check(
      rule,
      counterOf(decodeCounter(other?.value)) === 2,
      `Replaying mutation 2 must not re-execute its effects (row "b" became ${Json.show(other?.value)})`
    );
  }
);

/** 3. Gap rejection: a mutation id beyond last+1 is an error. */
const rule3GapRejection: Rule = Effect.fn("legation/BackendContract.rule3GapRejection")(function* ({
  backend,
  context,
  rows,
  start,
  check,
  expectOk,
  expectFail,
  lastIdOf,
  put,
}) {
  const rule = "rejects mutation-id gaps";
  yield* expectFail(
    rule,
    backend.applyMutations(context, [put(start + 4, rows, "c", { n: 4 })]),
    `mutation id ${start + 4} after lastMutationId ${start + 2}`
  );
  yield* check(
    rule,
    (yield* lastIdOf(rule)) === start + 2,
    "A rejected gap must not bump lastMutationId"
  );
  const fetched = yield* expectOk(rule, backend.getRows(context, rows, rowIds("c")));
  yield* check(rule, Array.isReadonlyArrayEmpty(fetched), "A rejected gap must not apply effects");
});

/** 4. Atomicity: a failed mutator bumps nothing. */
const rule4AtomicBump: Rule = Effect.fn("legation/BackendContract.rule4AtomicBump")(function* ({
  backend,
  context,
  start,
  check,
  expectRegisteredFailure,
  lastIdOf,
  mutation,
}) {
  const rule = "keeps the lastMutationId bump atomic with mutator effects";
  yield* expectRegisteredFailure(
    rule,
    backend.applyMutations(context, [mutation(start + 3, failAlways.name, {})]),
    failAlways.name,
    "failAlways"
  );
  yield* check(
    rule,
    (yield* lastIdOf(rule)) === start + 2,
    "A failed mutator must not bump lastMutationId"
  );
});

/** 5. Authoritative writes change row versions. */
const rule5VersionBump: Rule = Effect.fn("legation/BackendContract.rule5VersionBump")(function* ({
  backend,
  context,
  rows,
  start,
  check,
  expectOk,
  put,
}) {
  const rule = "changes the row version on every authoritative write";
  const [before] = yield* expectOk(rule, backend.getRows(context, rows, rowIds("a")));
  yield* expectOk(rule, backend.applyMutations(context, [put(start + 3, rows, "a", { n: 3 })]));
  const [after] = yield* expectOk(rule, backend.getRows(context, rows, rowIds("a")));
  yield* check(
    rule,
    before !== undefined && after !== undefined && before.version !== after.version,
    `Rewriting row "a" must change its version (was ${before?.version}, now ${after?.version})`
  );
});

/**
 * `evaluate` must return exactly the ids `Subset.apply` returns over
 * `reference`, order included. Returns the expected ids so a caller can
 * page on from them; `describe` renders the violation from both id lists.
 */
const expectEvaluation = Effect.fnUntraced(function* (
  { backend, context, check, expectOk }: Harness,
  rule: string,
  reference: ReadonlyArray<Subset.Row>,
  subset: Subset.Subset,
  describe: (expected: ReadonlyArray<string>, evaluated: ReadonlyArray<string>) => string
) {
  const expected = Subset.apply(reference, subset).map((row) => row.id);
  const evaluated = (yield* expectOk(rule, backend.evaluate(context, subset))).map(
    (entry) => entry.id
  );
  yield* check(rule, Json.show(evaluated) === Json.show(expected), describe(expected, evaluated));

  return expected;
});

/** The five hand-picked rows rule 6 starts from, in insertion order. */
const evalSeed: ReadonlyArray<readonly [string, EvalRow]> = [
  ["e1", { rank: 10, tag: "keep" }],
  ["e2", { rank: 40, tag: "keep" }],
  ["e3", { rank: 20, tag: "drop" }],
  ["e4", { rank: 30, tag: "keep" }],
  ["e5", { rank: 50, tag: "keep" }],
];

/**
 * The generated corpus rules 6 and 14 share: two columns, NULL
 * and astral values on, from the fixed seed, so every run sees the same rows,
 * predicates and order terms.
 */
const contractCorpus = Effect.suspend(() => {
  const columns: ReadonlyArray<FilterCorpus.Column> = [
    { name: "rank", kind: "integer" },
    { name: "tag", kind: "text" },
  ];
  const options: FilterCorpus.CorpusOptions = { nulls: true, astral: true };
  return FilterCorpus.generateCorpus({
    seed: FilterCorpus.DEFAULT_SEED,
    columns,
    // The guaranteed pool sweep plus a handful of random rows.
    rows: FilterCorpus.minimumRows(columns, options) + 10,
    predicates: 40,
    orderBys: 40,
    ...options,
  }).pipe(
    // `rows` is at least `minimumRows` by construction, so the corpus is never refused.
    Effect.orDie
  );
});

/** The corpus's subsets over the evaluation collection: one per predicate, some with a limit. */
const corpusSubsets = (
  h: Harness,
  corpus: Effect.Success<typeof contractCorpus>
): ReadonlyArray<Subset.Subset> =>
  corpus.predicates.map((where, index) =>
    Subset.make({
      collection: h.evalRows,
      where,
      ...Defined.fields({
        orderBy: Option.getOrUndefined(Array.get(corpus.orderBys, index % corpus.orderBys.length)),
        limit: index % 3 === 0 ? 1 + (index % 7) : undefined,
      }),
    })
  );

/**
 * The generated half of rule 6: a small corpus over the same two
 * columns, so every backend inherits the check for every operator in the
 * core: `evaluate` must return exactly what `Subset.apply` returns over the
 * same rows, order included, for random predicates, order terms, and
 * limits. NULL/absent values and astral text are on: ADR-0028 makes
 * Postgres normative for both and the JS evaluator is exact there,
 * so a backend whose storage treats NULL two-valued, orders NULL first
 * ascending, or compares text by UTF-16 code unit fails here by design.
 * String order is code-point order (ADR-0028 rule (c)): the `tag` pool
 * mixes case and accents, so a backend whose text column carries a locale
 * collation fails too — the contract requires `COLLATE "C"` (Postgres) or
 * `BINARY` (SQLite).
 */
const generatedCorpus = Effect.fnUntraced(function* (
  h: Harness,
  rule: string,
  reference: ReadonlyArray<Subset.Row>,
  nextMutationId: number
) {
  const corpus = yield* contractCorpus;
  const corpusRows = corpus.rows.map((row) => ({ id: Ids.rowId(`c-${row.id}`), value: row.value }));
  yield* h.expectOk(
    rule,
    h.backend.applyMutations(
      h.context,
      corpusRows.map((row, index) => h.put(nextMutationId + index, h.evalRows, row.id, row.value))
    )
  );
  const all = [...reference, ...corpusRows];
  yield* Effect.forEach(
    corpusSubsets(h, corpus),
    (subset, index) =>
      expectEvaluation(h, rule, all, subset, (expected, evaluated) =>
        FilterCorpus.formatDisagreement({
          seed: corpus.seed,
          subject: `generated subset ${index}${subset.limit !== undefined ? ` (limit ${subset.limit})` : ""}`,
          predicate: subset.where,
          orderBy: subset.orderBy,
          rows: all,
          results: { "Subset.apply": expected, "backend.evaluate": evaluated },
          reproduce: "the contract corpus uses FilterCorpus.DEFAULT_SEED, not the environment",
        })
      ),
    { concurrency: 1, discard: true }
  );
});

/** 6. Evaluate matches the reference subset semantics (Subset.apply). */
const rule6ReferenceSemantics: Rule = Effect.fn("legation/BackendContract.rule6ReferenceSemantics")(
  function* (h) {
    const rule = "evaluates subsets with the reference semantics (Subset.apply)";
    yield* h.expectOk(
      rule,
      h.backend.applyMutations(
        h.context,
        evalSeed.map(([id, value], index) => h.put(h.start + 4 + index, h.evalRows, id, value))
      )
    );
    const reference = evalSeed.map(([id, value]) => ({ id: Ids.rowId(id), value }));

    const limited = Subset.make({
      collection: h.evalRows,
      where: RowPredicate.eq("tag", "keep"),
      orderBy: [{ field: "rank", direction: "desc" }],
      limit: 2,
    });
    const expectedLimited = yield* expectEvaluation(
      h,
      rule,
      reference,
      limited,
      (expected, evaluated) =>
        `where+orderBy+limit: expected ${Json.show(expected)}, got ${Json.show(evaluated)}`
    );

    const paged = Subset.make({
      collection: h.evalRows,
      where: RowPredicate.eq("tag", "keep"),
      orderBy: [{ field: "rank", direction: "desc" }],
      limit: 2,
      ...Defined.fields({ cursor: Option.getOrUndefined(Array.last(expectedLimited)) }),
    });
    yield* expectEvaluation(
      h,
      rule,
      reference,
      paged,
      (expected, evaluated) =>
        `cursor page: expected ${Json.show(expected)}, got ${Json.show(evaluated)}`
    );

    const keyed = Subset.make({
      collection: h.evalRows,
      where: RowPredicate.eq("tag", "keep"),
      orderBy: [{ field: "rank", direction: "desc" }],
      limit: 2,
      after: { id: "e2", values: [40] },
    });
    yield* expectEvaluation(
      h,
      rule,
      reference,
      keyed,
      (expected, evaluated) =>
        `keyset page: expected ${Json.show(expected)}, got ${Json.show(evaluated)}`
    );

    const stale: Subset.Subset = {
      ...keyed,
      cursor: "deleted",
      after: { id: "deleted", values: [40] },
    };
    yield* expectEvaluation(
      h,
      rule,
      reference,
      stale,
      (expected, evaluated) =>
        `keyset page without its cursor row: expected ${Json.show(expected)}, got ${Json.show(evaluated)}`
    );

    yield* generatedCorpus(h, rule, reference, h.start + 4 + evalSeed.length);
  }
);

/** 7. getRows omits missing ids. */
const rule7OmitsMissingIds: Rule = Effect.fn("legation/BackendContract.rule7OmitsMissingIds")(
  function* ({ backend, context, rows, check, expectOk }) {
    const rule = "omits missing ids from getRows";
    const fetched = yield* expectOk(
      rule,
      backend.getRows(context, rows, rowIds("a", "does-not-exist"))
    );
    yield* check(
      rule,
      fetched.length === 1 && fetched[0]?.id === "a",
      `Expected exactly row "a", got ${Json.show(fetched.map((row) => row.id))}`
    );
  }
);

/** 8. Client groups are isolated. */
const rule8ClientGroupIsolation: Rule = Effect.fn(
  "legation/BackendContract.rule8ClientGroupIsolation"
)(function* ({ backend, context, clientId, check, expectOk }) {
  const rule = "isolates lastMutationIds between client groups";
  const other: SyncContext = { clientGroupId: Ids.clientGroupId(`${context.clientGroupId}-other`) };
  const ids = yield* expectOk(rule, backend.lastMutationIds(other));
  yield* check(
    rule,
    (ids[clientId] ?? 0) === 0,
    `A fresh client group must not see another group's mutation ids (got ${ids[clientId]})`
  );
});

/**
 * 9. Permanent rejection: the poison mutation is acknowledged (its id
 *    bumped) with no effects, and the mutation queued behind it applies.
 */
const rule9PermanentRejection: Rule = Effect.fn("legation/BackendContract.rule9PermanentRejection")(
  function* (h) {
    const { backend, context, clientId, rows, check, expectOk } = h;
    const rule = "acknowledges a permanent rejection without effects and applies those behind it";
    const startId = yield* h.lastIdOf(rule);
    const result = yield* expectOk(
      rule,
      backend.applyMutations(context, [
        h.reject(startId + 1, rows, "poison"),
        h.put(startId + 2, rows, "behind", { n: 1 }),
      ])
    );
    yield* check(
      rule,
      result.lastMutationIds[clientId] === startId + 2,
      `A rejection must still bump lastMutationId (expected ${startId + 2}, got ${result.lastMutationIds[clientId]})`
    );
    yield* check(
      rule,
      (result.rejected ?? []).some(
        (entry) => entry.clientId === clientId && entry.mutationId === startId + 1
      ),
      "The rejected mutation must appear in the result's `rejected` list"
    );
    const poison = yield* expectOk(rule, backend.getRows(context, rows, rowIds("poison")));
    yield* check(
      rule,
      Array.isReadonlyArrayEmpty(poison),
      "A rejected mutation must leave no effects (its staged write must roll back)"
    );
    const behind = yield* expectOk(rule, backend.getRows(context, rows, rowIds("behind")));
    yield* check(
      rule,
      behind.length === 1,
      "A mutation queued behind a rejected one must still apply in the same push"
    );
  }
);

/**
 * 10. Transient failure after a write: the failed mutator's write is discarded
 *     (the row keeps its value and version, and a new row is not created) and
 *     the id is not bumped, so the client's retry applies the mutation again.
 */
const rule10WriteThenFail: Rule = Effect.fn("legation/BackendContract.rule10WriteThenFail")(
  function* (h) {
    const { backend, context, rows, check, expectOk } = h;
    const rule = "discards a transiently failed mutation's writes and does not bump";
    const startId = yield* h.lastIdOf(rule);
    const [before] = yield* expectOk(rule, backend.getRows(context, rows, rowIds("a")));
    yield* check(rule, before !== undefined, 'Row "a" must exist before the probe');

    const attempt = (id: string) =>
      backend.applyMutations(context, [
        h.mutation(startId + 1, writeThenFail.name, { collection: rows, id }),
      ]);

    // An unregistered mutator is also a BackendError, which would let an
    // unregistered backend pass this rule vacuously: expectRegisteredFailure
    // reports that case as a missing registration.
    yield* h.expectRegisteredFailure(rule, attempt("a"), writeThenFail.name, "writeThenFail");

    const [after] = yield* expectOk(rule, backend.getRows(context, rows, rowIds("a")));
    yield* check(
      rule,
      after?.version === before?.version && Json.show(after?.value) === Json.show(before?.value),
      `A failed write must leave row "a" unchanged (was ${Json.show(before?.value)} at version ${before?.version}, now ${Json.show(after?.value)} at version ${after?.version})`
    );

    yield* Effect.exit(attempt("ghost"));
    const ghost = yield* expectOk(rule, backend.getRows(context, rows, rowIds("ghost")));
    yield* check(rule, Array.isReadonlyArrayEmpty(ghost), "A failed write must not create a row");

    yield* check(
      rule,
      (yield* h.lastIdOf(rule)) === startId,
      "A failed write must not bump lastMutationId"
    );
  }
);

/** How many times a transient `BackendError` is retried, as the client's own retry would. */
const TRANSIENT_RETRIES = 3;

/**
 * Scheduler turns the rule gives the peer to commit while the parked handler
 * waits, when the backend supplies no `awaitPeer`. A backend that runs the peer
 * at once commits it within a few turns. One that serialises it behind the parked
 * call (SQLite's writer lock, a server lock) keeps it waiting, and the rule then
 * releases the handler anyway. Counted in turns, not time, so the rule never reads
 * the wall clock. On PostgreSQL the peer's statements are real I/O, so this turn
 * count does not reach the overlap: that backend observes the peer through
 * `awaitPeer` instead.
 */
const PEER_TURNS = 1000;

/** The gate name for a mutation that parks at nothing: no registered gate has this name. */
const NO_GATE = "";

const retryTransient = <A>(effect: Effect.Effect<A, BackendError>) =>
  effect.pipe(
    Effect.retry({
      times: TRANSIENT_RETRIES,
      while: (error) => Predicate.isTagged(error, "BackendError"),
    })
  );

/** Runs the scheduler until `peerSettled` reads true, or `PEER_TURNS` turns have passed. */
const settleByTurns = (peerSettled: Effect.Effect<boolean>): Effect.Effect<void> => {
  // Each turn checks first, then yields, until settled or out of turns.
  const turn = (left: number): Effect.Effect<void> =>
    left <= 0
      ? Effect.void
      : Effect.flatMap(peerSettled, (settled) =>
          settled ? Effect.void : Effect.andThen(Effect.yieldNow, turn(left - 1))
        );
  return turn(PEER_TURNS);
};

/**
 * 11. Serialisable across client groups (guarantee 1). Group X reads a
 *     counter and parks after the read. Group Y increments the same counter and
 *     commits while X is parked. Then X resumes and increments. Both increments
 *     must land, so the counter reads 2. A backend whose handler read is not
 *     validated at commit writes X's stale count over Y's and reads 1. A backend
 *     that serialises the two (a lock, or serialisable isolation) either orders
 *     them or refuses one with a transient `BackendError`, which the harness
 *     retries. Y waits behind X on a backend that serialises by lock, so the rule
 *     releases X once the peer has settled, or blocked on X's lock, and does not
 *     deadlock. That wait is the backend's `awaitPeer`, or `PEER_TURNS` turns when
 *     it supplies none. A PostgreSQL run needs `awaitPeer` to reach the overlap at
 *     all. D1 does not meet guarantee 1: it has no transaction to
 *     isolate the read from another group's commit, so it is not run through this
 *     contract, and this rule does not claim it.
 */
const rule11CrossGroupLostUpdate: Rule = Effect.fn(
  "legation/BackendContract.rule11CrossGroupLostUpdate"
)(function* (h) {
  const rule = "keeps a read-modify-write across client groups from losing an update (guarantee 1)";
  const startId = yield* h.lastIdOf(rule);
  const row = "race";
  yield* h.expectOk(
    rule,
    h.backend.applyMutations(h.context, [h.put(startId + 1, h.rows, row, { n: 0 })])
  );

  // The peer group has its own ledger. A restarted run expects the one it left, and
  // the check runs before the gate is registered, so a failure leaves no parked handler behind.
  const peer: SyncContext = { clientGroupId: Ids.clientGroupId(`${h.context.clientGroupId}-peer`) };
  const peerLedger = (yield* h.expectOk(rule, h.backend.lastMutationIds(peer)))[h.clientId] ?? 0;
  yield* h.check(
    rule,
    peerLedger === h.peerStart,
    ledgerMismatch("peer group", h.clientId, h.peerStart, peerLedger)
  );

  const parked = yield* h.gates.open(`${h.context.clientGroupId}/race`);
  const increment = (mutationId: number, gateName: string) =>
    h.mutation(mutationId, countUp.name, { collection: h.rows, id: row, gate: gateName });

  const run = Effect.fnUntraced(function* () {
    const first = yield* Effect.forkChild(
      retryTransient(h.backend.applyMutations(h.context, [increment(startId + 2, parked.name)]))
    );
    // Either X has parked after its read, or X finished without parking.
    const firstEarly = yield* Effect.raceFirst(
      parked.entered.pipe(Effect.as(undefined)),
      Effect.exit(Fiber.join(first))
    );
    if (firstEarly !== undefined) {
      const failure = Exit.findErrorOption(firstEarly);
      if (Option.isSome(failure) && isUnregisteredFailure(failure.value, countUp.name)) {
        return yield* h.check(
          rule,
          false,
          `${countUp.name} is not registered: register BackendContract.countUp`
        );
      }
      return yield* h.check(
        rule,
        false,
        Option.isSome(failure)
          ? `Backend failed unexpectedly: ${failure.value.message}`
          : `${countUp.name} finished without reaching park(): its handler must call ParkGates.park between its read and its write`
      );
    }

    const peerDone = yield* Deferred.make<void>();
    const second = yield* Effect.forkChild(
      retryTransient(h.backend.applyMutations(peer, [increment(h.peerStart + 1, NO_GATE)])).pipe(
        Effect.ensuring(Deferred.succeed(peerDone, undefined))
      )
    );
    const peerSettled = Deferred.isDone(peerDone);
    yield* Option.getOrElse(h.awaitPeer, () => settleByTurns)(peerSettled);
    yield* parked.release;
    const firstExit = yield* Effect.exit(Fiber.join(first));
    const peerExit = yield* Effect.exit(Fiber.join(second));
    const failed = Array.findFirst(
      [
        ["first", firstExit],
        ["peer", peerExit],
      ] as const,
      ([label, exit]) => Option.map(Exit.findErrorOption(exit), (error) => ({ label, error }))
    );
    if (Option.isSome(failed)) {
      return yield* h.check(
        rule,
        false,
        `The ${failed.value.label} increment failed: ${failed.value.error.message}`
      );
    }

    const [stored] = yield* h.expectOk(rule, h.backend.getRows(h.context, h.rows, rowIds(row)));
    const count = counterOf(decodeCounter(stored?.value));
    return yield* h.check(
      rule,
      count === 2,
      `Two increments of "${row}" from two client groups must leave it at 2, got ${count}: a committed write was lost to the other group's concurrent commit`
    );
  });

  yield* run();
}, Effect.scoped);

/**
 * 12. Own writes reach getRows. A listing (`evaluate`) may cache a row, and a
 *     later write of that row through the same backend must show in `getRows` with no
 *     re-list: an update reads back the post-write value, and a delete makes `getRows`
 *     omit the row. A backend that caches listed rows and does not bring its cache into
 *     line with its own writes passes rules 1 to 11 and fails here.
 */
const rule12OwnWritesReachGetRows: Rule = Effect.fn(
  "legation/BackendContract.rule12OwnWritesReachGetRows"
)(function* (h) {
  const { backend, context, check, expectOk, put } = h;
  const rule = "getRows reflects this backend's own writes to rows a listing has cached";
  const collection = h.evalRows;
  const kept = RowId.make("cached-kept");
  const gone = RowId.make("cached-gone");
  const startId = yield* h.lastIdOf(rule);
  yield* expectOk(
    rule,
    backend.applyMutations(context, [
      put(startId + 1, collection, kept, { n: 1 }),
      put(startId + 2, collection, gone, { n: 1 }),
    ])
  );
  const listed = (yield* expectOk(
    rule,
    backend.evaluate(context, Subset.make({ collection }))
  )).map((entry) => entry.id);
  yield* check(
    rule,
    listed.includes(kept) && listed.includes(gone),
    `The listing must return both seeded rows so the backend can cache them, got ${Json.show(listed)}`
  );

  yield* expectOk(
    rule,
    backend.applyMutations(context, [put(startId + 3, collection, kept, { n: 2 })])
  );
  const [updated] = yield* expectOk(rule, backend.getRows(context, collection, rowIds(kept)));
  yield* check(
    rule,
    counterOf(decodeCounter(updated?.value)) === 2,
    `An update must show in getRows without a re-list: row "${kept}" reads ${Json.show(updated?.value)}`
  );

  yield* expectOk(
    rule,
    backend.applyMutations(context, [
      h.mutation(startId + 4, delRow.name, { collection, id: gone }),
    ])
  );
  const removed = yield* expectOk(rule, backend.getRows(context, collection, rowIds(gone)));
  yield* check(
    rule,
    Array.isReadonlyArrayEmpty(removed),
    `A delete must make getRows omit the row without a re-list: row "${gone}" still reads ${Json.show(removed[0]?.value)}`
  );
});

/**
 * 13. Rejection memory: a permanent rejection is listed by `rejections`, with
 *     the reason `applyMutations` reported for it, so a pull whose watermark
 *     covers it can report it. A client whose push response was lost
 *     learns the outcome from that list. A backend with `ledger` gives the
 *     same watermark and rejections from it as from `lastMutationIds` and
 *     `rejections`.
 */
const rule13ListsRejections: Rule = Effect.fn("legation/BackendContract.rule13ListsRejections")(
  function* (h) {
    const { backend, context, clientId, rows, check, expectOk } = h;
    const rule =
      "lists a permanent rejection, with the reason applyMutations reported, in rejections";
    const startId = yield* h.lastIdOf(rule);
    const result = yield* expectOk(
      rule,
      backend.applyMutations(context, [h.reject(startId + 1, rows, "listed")])
    );
    const reported = (result.rejected ?? []).find(
      (entry) => entry.clientId === clientId && entry.mutationId === startId + 1
    );
    yield* check(
      rule,
      reported !== undefined,
      "The rejected mutation must appear in the result's `rejected` list"
    );
    const listed = yield* expectOk(rule, backend.rejections(context));
    yield* check(
      rule,
      listed.some(
        (entry) =>
          entry.clientId === clientId &&
          entry.mutationId === startId + 1 &&
          entry.reason === reported?.reason
      ),
      `A permanent rejection must be listed by rejections with the reason applyMutations reported (${Json.show(reported?.reason)}), got ${Json.show(listed)}`
    );
    if (backend.ledger === undefined) return;
    const ledger = yield* expectOk(rule, backend.ledger(context));
    const watermark = yield* expectOk(rule, backend.lastMutationIds(context));
    yield* check(
      rule,
      Hash.canonicalJson(ledger.lastMutationIds) === Hash.canonicalJson(watermark) &&
        Hash.canonicalJson(sortedRejections(ledger.rejections)) ===
          Hash.canonicalJson(sortedRejections(listed)),
      `ledger must give what lastMutationIds and rejections give: ${Json.show(ledger)} against ${Json.show({ lastMutationIds: watermark, rejections: listed })}`
    );
  }
);

// Rejections in a fixed order, to compare two listings.
const sortedRejections = (rejections: ReadonlyArray<RejectedMutation>) =>
  Array.sort(
    rejections,
    Order.combine(
      Order.mapInput(Order.String, (entry: RejectedMutation) => entry.clientId),
      Order.mapInput(Order.Number, (entry: RejectedMutation) => entry.mutationId)
    )
  );

/**
 * 14. `evaluateMany`, when the backend provides it, equals per-subset
 *     `evaluate`: for rule 6's subsets over its rows (the hand-picked windows
 *     and the generated corpus) plus whole-collection subsets of both contract
 *     collections, asked in one call, each list holds the same entries, ids
 *     and versions, in the same order, as `evaluate` gives that subset. Asking
 *     for no subsets gives no lists. A backend without `evaluateMany` passes
 *     vacuously: a pull falls back to `evaluate`.
 */
/** Whether two entry lists hold the same ids and versions in the same order. */
const sameEntries = (
  left: ReadonlyArray<SubsetEntry>,
  right: ReadonlyArray<SubsetEntry>
): boolean =>
  left.length === right.length &&
  left.every(
    (entry, index) => entry.id === right[index]?.id && entry.version === right[index]?.version
  );

/** An entry list for a violation message: `id@version`, comma-separated. */
const describeEntries = (entries: ReadonlyArray<SubsetEntry>): string =>
  entries.map((entry) => `${entry.id}@${entry.version}`).join(", ");

/**
 * The subsets rules 14 and 15 ask for in one call: whole-collection subsets of
 * both contract collections, two windows of one predicate (a limit, then a
 * cursor too) and rule 6's generated corpus.
 */
const batchSubsets = (h: Harness): Effect.Effect<ReadonlyArray<Subset.Subset>> =>
  Effect.map(contractCorpus, (corpus) => {
    const keep = RowPredicate.eq("tag", "keep");
    const byRank = [{ field: "rank", direction: "desc" as const }];
    return [
      Subset.make({ collection: h.evalRows }),
      Subset.make({ collection: h.rows }),
      Subset.make({ collection: h.evalRows, where: keep, orderBy: byRank, limit: 2 }),
      Subset.make({ collection: h.evalRows, where: keep, orderBy: byRank, limit: 2, cursor: "e5" }),
      Subset.make({
        collection: h.evalRows,
        where: keep,
        orderBy: byRank,
        limit: 2,
        after: { id: "e2", values: [40] },
      }),
      ...corpusSubsets(h, corpus),
    ];
  });

/** A batch answer holds one entry per subset asked. */
const checkOnePerSubset = (
  h: Harness,
  rule: string,
  subsets: ReadonlyArray<Subset.Subset>,
  answers: ReadonlyArray<unknown>,
  what: string
): Effect.Effect<void, ContractViolation> =>
  h.check(
    rule,
    answers.length === subsets.length,
    `Expected ${subsets.length} ${what}, one per subset, got ${answers.length}`
  );

/** A batch method asked for no subsets answers nothing. */
const checkNoneForNone = (
  h: Harness,
  rule: string,
  method: string,
  asked: Effect.Effect<ReadonlyArray<unknown>, BackendError>
): Effect.Effect<void, ContractViolation> =>
  Effect.flatMap(h.expectOk(rule, asked), (none) =>
    h.check(
      rule,
      Array.isReadonlyArrayEmpty(none),
      `Asked for no subsets, ${method} gave ${none.length} answers`
    )
  );

const rule14EvaluateManyEquivalence: Rule = Effect.fn(
  "legation/BackendContract.rule14EvaluateManyEquivalence"
)(function* (h) {
  const many = h.backend.evaluateMany;
  if (many === undefined) return;
  const rule = "evaluateMany equals per-subset evaluate";
  const subsets = yield* batchSubsets(h);
  const batched = yield* h.expectOk(rule, many(h.context, subsets));
  yield* checkOnePerSubset(h, rule, subsets, batched, "entry lists");
  yield* Effect.forEach(
    subsets,
    (subset, index) =>
      Effect.gen(function* () {
        const single = yield* h.expectOk(rule, h.backend.evaluate(h.context, subset));
        const together = batched[index] ?? [];
        yield* h.check(
          rule,
          sameEntries(together, single),
          `Subset ${index} over "${subset.collection}": evaluate gave [${describeEntries(single)}], evaluateMany gave [${describeEntries(together)}]`
        );
      }),
    { concurrency: 1, discard: true }
  );
  yield* checkNoneForNone(h, rule, "evaluateMany", many(h.context, []));
});

/**
 * 15. `evaluateCounted`, when the backend provides it, answers rule 14's
 *     subsets, asked in one call, each with `evaluate`'s entries for that
 *     subset and a `total` equal to the number of entries `evaluate` gives
 *     the subset without its window (`Subset.unwindowed`): the rows its
 *     `where` matches, whatever its `orderBy`, `limit` and `cursor`. Asking for
 *     no subsets gives no answers. A backend without `evaluateCounted` passes
 *     vacuously: a pull then carries no totals.
 */
const rule15EvaluateCountedTotals: Rule = Effect.fn(
  "legation/BackendContract.rule15EvaluateCountedTotals"
)(function* (h) {
  const counted = h.backend.evaluateCounted;
  if (counted === undefined) return;
  const rule = "evaluateCounted equals evaluate, with the unwindowed total";
  const subsets = yield* batchSubsets(h);
  const answers = yield* h.expectOk(rule, counted(h.context, subsets));
  yield* checkOnePerSubset(h, rule, subsets, answers, "answers");
  yield* Effect.forEach(
    subsets,
    (subset, index) =>
      Effect.gen(function* () {
        const single = yield* h.expectOk(rule, h.backend.evaluate(h.context, subset));
        const whole = yield* h.expectOk(
          rule,
          h.backend.evaluate(h.context, Subset.unwindowed(subset))
        );
        const answer = answers[index];
        yield* h.check(
          rule,
          answer !== undefined && sameEntries(answer.entries, single),
          `Subset ${index} over "${subset.collection}": evaluate gave [${describeEntries(single)}], evaluateCounted gave [${describeEntries(answer?.entries ?? [])}]`
        );
        yield* h.check(
          rule,
          answer?.total === whole.length,
          `Subset ${index} over "${subset.collection}": its where matches ${whole.length} rows, evaluateCounted reported a total of ${answer?.total}`
        );
      }),
    { concurrency: 1, discard: true }
  );
  yield* checkNoneForNone(h, rule, "evaluateCounted", counted(h.context, []));
});

/**
 * 16. A nested `Exists` resolves innermost first (ADR-0028 §3): each level
 *     reads its own collection, drops NULL foreign values, and three-valued
 *     logic holds through `Not` at every level. Three levels span both contract
 *     collections: orgs (the evaluation collection), projects (the write
 *     collection) and todos (the evaluation collection again). A backend that
 *     does not support `Exists` may refuse the subset with a `BackendError`;
 *     answering differently fails.
 */
/** A nested-`Exists` fixture row: `rank` is its key, `n` the key it points at. */
interface NestedRow {
  readonly tag: string;
  readonly rank?: number;
  readonly n?: number;
}

const nestedOrgs: ReadonlyArray<readonly [string, NestedRow]> = [
  // org 101 is active, 102 inactive; the third active org has no key (NULL).
  ["nx-o1", { tag: "nx-org", rank: 101, n: 1 }],
  ["nx-o2", { tag: "nx-org", rank: 102, n: 0 }],
  ["nx-o3", { tag: "nx-org", n: 1 }],
];
const nestedProjects: ReadonlyArray<readonly [string, NestedRow]> = [
  // `n` names the project's org, `rank` is the project's key.
  ["nx-p1", { tag: "nx-proj", n: 101, rank: 201 }],
  ["nx-p2", { tag: "nx-proj", n: 102, rank: 202 }],
  ["nx-p3", { tag: "nx-proj", n: 103, rank: 203 }],
  ["nx-p4", { tag: "nx-proj", rank: 204 }],
];
const nestedTodos: ReadonlyArray<readonly [string, NestedRow]> = [
  // `rank` names the todo's project.
  ["nx-t1", { tag: "nx-todo", rank: 201 }],
  ["nx-t2", { tag: "nx-todo", rank: 202 }],
  ["nx-t3", { tag: "nx-todo", rank: 203 }],
  ["nx-t4", { tag: "nx-todo", rank: 204 }],
  ["nx-t5", { tag: "nx-todo" }],
];

const rule16NestedExists: Rule = Effect.fn("legation/BackendContract.rule16NestedExists")(
  function* (h) {
    const rule = "resolves a nested Exists innermost first, or refuses it";
    const startId = yield* h.lastIdOf(rule);
    const seeds = [
      ...nestedOrgs.map((seed) => [h.evalRows, seed] as const),
      ...nestedProjects.map((seed) => [h.rows, seed] as const),
      ...nestedTodos.map((seed) => [h.evalRows, seed] as const),
    ];
    yield* h.expectOk(
      rule,
      h.backend.applyMutations(
        h.context,
        seeds.map(([collection, [id, value]], index) =>
          h.put(startId + 1 + index, collection, id, value)
        )
      )
    );
    // Active orgs' keys: {101}; the keyless active org is left out, not NULL.
    const activeOrg = RowPredicate.exists({
      collection: h.evalRows,
      localField: "n",
      foreignField: "rank",
      where: RowPredicate.and(RowPredicate.eq("tag", "nx-org"), RowPredicate.eq("n", 1)),
    });
    const todosOf = (projectWhere: RowPredicate.Predicate) =>
      Subset.make({
        collection: h.evalRows,
        where: RowPredicate.and(
          RowPredicate.eq("tag", "nx-todo"),
          RowPredicate.exists({
            collection: h.rows,
            localField: "rank",
            foreignField: "rank",
            where: RowPredicate.and(RowPredicate.eq("tag", "nx-proj"), projectWhere),
          })
        ),
        orderBy: [{ field: "rank", direction: "asc" }],
      });
    const cases: ReadonlyArray<readonly [string, Subset.Subset, ReadonlyArray<string>]> = [
      // p1's org is active.
      ["todos of an active org", todosOf(activeOrg), ["nx-t1"]],
      // p2 and p3 are definitely not in {101}; p4's NULL org is unknown. A NULL
      // kept in the inner allow-set would make every project unknown here.
      ["todos of no active org", todosOf(RowPredicate.not(activeOrg)), ["nx-t2", "nx-t3"]],
      // Negated at the outer level: t5's NULL project is unknown.
      [
        "todos outside the active orgs' projects",
        Subset.make({
          collection: h.evalRows,
          where: RowPredicate.and(
            RowPredicate.eq("tag", "nx-todo"),
            RowPredicate.not(
              RowPredicate.exists({
                collection: h.rows,
                localField: "rank",
                foreignField: "rank",
                where: RowPredicate.and(RowPredicate.eq("tag", "nx-proj"), activeOrg),
              })
            )
          ),
          orderBy: [{ field: "rank", direction: "asc" }],
        }),
        ["nx-t2", "nx-t3", "nx-t4"],
      ],
    ];
    yield* Effect.forEach(
      cases,
      ([what, subset, expected]) =>
        Effect.flatMap(Effect.exit(h.backend.evaluate(h.context, subset)), (exit) => {
          // A refusal is allowed: the backend does not support Exists.
          if (Exit.isFailure(exit)) return Effect.void;
          const evaluated = exit.value.map((entry) => entry.id);
          return h.check(
            rule,
            Json.show(evaluated) === Json.show(expected),
            `${what}: expected ${Json.show(expected)}, got ${Json.show(evaluated)}`
          );
        }),
      { concurrency: 1, discard: true }
    );
  }
);

/**
 * 17. A push no retry can fix fails as such: an unknown mutator with
 * `UnknownMutator.make`, args that fail their mutator's schema with
 * `InvalidArgs.make`, so the sync server refuses it as `Invalid` and the
 * client does not retry it. Neither bumps the ledger.
 */
const rule17PermanentRequestFailures: Rule = Effect.fn(
  "legation/BackendContract.rule17PermanentRequestFailures"
)(function* (h) {
  const rule = "fails an unknown mutator or invalid args as a request that can never succeed";
  const startId = yield* h.lastIdOf(rule);
  const expectTyped = (
    pushed: Mutation,
    isTyped: (error: unknown) => boolean,
    what: string,
    builder: string
  ) =>
    Effect.exit(h.backend.applyMutations(h.context, [pushed])).pipe(
      Effect.flatMap((exit) => {
        const failure = Exit.findErrorOption(exit);
        return h.check(
          rule,
          Option.isSome(failure) && isTyped(failure.value),
          Option.isSome(failure)
            ? `${what} must fail with ${builder}, got: ${failure.value.message}`
            : `${what} must fail`
        );
      })
    );
  yield* expectTyped(
    h.mutation(startId + 1, "contract/__unregistered", {}),
    UnknownMutator.isError,
    "A push for an unregistered mutator",
    "UnknownMutator.make"
  );
  yield* expectTyped(
    h.mutation(startId + 1, "constructor", {}),
    UnknownMutator.isError,
    "A push for a mutator named after an inherited object property",
    "UnknownMutator.make"
  );
  yield* expectTyped(
    h.mutation(startId + 1, putRow.name, { collection: h.rows }),
    InvalidArgs.isError,
    `A push whose args fail ${putRow.name}'s schema`,
    "InvalidArgs.make"
  );
  yield* h.check(
    rule,
    (yield* h.lastIdOf(rule)) === startId,
    "A push that can never succeed must not bump lastMutationId"
  );
});

/** The contract, in the order the rules build on one another's state. */
/**
 * 18. The change log (guarantee 5), when the backend keeps one, reports a
 *     write since every position taken before it: `changedSince` a position
 *     from before a push answers, and its answer names the collection the push
 *     wrote. A backend that leaves out a written collection lets a pull keep a
 *     stale answer (ADR-0040). Reporting more than was written is allowed.
 */
const rule18ChangeLogReportsWrites: Rule = Effect.fn(
  "legation/BackendContract.rule18ChangeLogReportsWrites"
)(function* (h) {
  const log = h.backend.changeLog;
  if (log === undefined) return;
  const rule = "changeLog reports every collection written since a position";
  const collection = h.evalRows;
  const before = yield* h.expectOk(rule, log.position(h.context));
  const startId = yield* h.lastIdOf(rule);
  yield* h.expectOk(
    rule,
    h.backend.applyMutations(h.context, [h.put(startId + 1, collection, "change-log", { n: 1 })])
  );
  const written = yield* h.expectOk(rule, log.changedSince(h.context, before));
  yield* h.check(
    rule,
    Option.isSome(written),
    `changedSince must answer for a position this backend just issued ("${before}"), got none`
  );
  yield* h.check(
    rule,
    Option.exists(written, HashSet.has(collection)),
    `A write to "${collection}" after position "${before}" must be reported, got ${Json.show(
      Option.map(written, (set) => Array.fromIterable(set))
    )}`
  );
});

/** The client {@link rule19ClientHasOneOwner} binds, and who it binds it to. */
const OWNED_CLIENT = "contract-owned-client";
const OWNER = "contract/owner";
/** A client {@link rule19ClientHasOneOwner} only ever pushes new mutations under anonymously. */
const SHARED_CLIENT = "contract-shared-client";

/**
 * 19. A client id belongs to the first principal that pushes with it
 *     (`SyncContext.principal`): a push under it from another principal, or from
 *     nobody, fails with `ClientOwner.make` and changes nothing, so it cannot use
 *     up the ids of the owner's own writes. The owner keeps pushing. Only a push
 *     that commits something claims a client: a replay does not. The ledger a
 *     client's owner sees is reported to no one else.
 */
const rule19ClientHasOneOwner: Rule = Effect.fn("legation/BackendContract.rule19ClientHasOneOwner")(
  function* (h) {
    const rule = "refuses a push under a client id that belongs to another principal";
    const collection = h.evalRows;
    const owner = { ...h.context, principal: OWNER };
    const lastId = Effect.map(
      h.expectOk(rule, h.backend.lastMutationIds(owner)),
      (ids) => ids[OWNED_CLIENT] ?? 0
    );
    const push = (principal: string | undefined, id: number, clientId = OWNED_CLIENT) =>
      h.backend.applyMutations({ ...h.context, principal }, [
        { ...h.put(id, collection, "owned", { n: id }), clientId },
      ]);
    const unowned = yield* h.expectOk(rule, h.backend.lastMutationIds(h.context));
    const shared = (unowned[SHARED_CLIENT] ?? 0) + 1;
    yield* h.expectOk(rule, push(undefined, shared, SHARED_CLIENT));
    yield* h.expectOk(rule, push(OWNER, shared, SHARED_CLIENT));
    yield* h.expectOk(rule, push(undefined, shared + 1, SHARED_CLIENT));
    const start = yield* lastId;
    yield* h.expectOk(rule, push(OWNER, start + 1));
    yield* Effect.forEach(
      ["contract/other", undefined],
      (principal) =>
        Effect.flatMap(Effect.exit(push(principal, start + 2)), (exit) =>
          h.check(
            rule,
            Option.exists(Exit.findErrorOption(exit), ClientOwner.isError),
            `A push as ${principal ?? "an anonymous caller"} must fail with ClientOwner.make`
          )
        ),
      { concurrency: 1, discard: true }
    );
    const after = yield* lastId;
    yield* h.check(
      rule,
      after === start + 1,
      `A refused push must not move the client's ledger: expected ${start + 1}, got ${after}`
    );
    yield* h.expectOk(rule, push(OWNER, start + 2));
    yield* Effect.forEach(
      ["contract/other", undefined],
      (principal) =>
        Effect.gen(function* () {
          const context = { ...h.context, principal };
          const watermark = yield* h.expectOk(rule, h.backend.lastMutationIds(context));
          const ledger = yield* h.expectOk(rule, ledgerOf(h.backend, context));
          yield* h.check(
            rule,
            !(OWNED_CLIENT in watermark) &&
              !(OWNED_CLIENT in ledger.lastMutationIds) &&
              ledger.rejections.every(({ clientId }) => clientId !== OWNED_CLIENT),
            `The ledger of an owned client must not be reported to ${principal ?? "an anonymous caller"}`
          );
        }),
      { concurrency: 1, discard: true }
    );
  }
);

const rules: ReadonlyArray<Rule> = [
  rule1InOrderApplication,
  rule2IdempotentSkip,
  rule3GapRejection,
  rule4AtomicBump,
  rule5VersionBump,
  rule6ReferenceSemantics,
  // Before the rejection rules: a later push makes a backend forget the
  // rejections they leave, which a restarted run reads back.
  rule16NestedExists,
  rule17PermanentRequestFailures,
  rule7OmitsMissingIds,
  rule8ClientGroupIsolation,
  rule9PermanentRejection,
  rule10WriteThenFail,
  rule11CrossGroupLostUpdate,
  rule12OwnWritesReachGetRows,
  rule13ListsRejections,
  rule14EvaluateManyEquivalence,
  rule15EvaluateCountedTotals,
  rule18ChangeLogReportsWrites,
  rule19ClientHasOneOwner,
];

// ─── Verification ────────────────────────────────────────────────────────────

/**
 * Verify a backend against the contract. The backend must have the contract
 * mutators registered and the contract collections empty. On a fresh client group
 * the contract expects the backend to report a ledger of 0 for its client. A run
 * over a restarted backend passes the ledger it expects as `restoredLedger`: the
 * contract first checks the backend reports exactly that, failing a backend that
 * forgot its ledger, and then numbers its mutations from it.
 *
 * It needs {@link ParkGates}, the same instance the backend's handlers park at,
 * and no live clock, so it runs as is under `@effect/vitest`, with the backend
 * and its gates from a layer:
 *
 * ```ts
 * const MyBackendLayer = Layer.effect(Backend)(
 *   Effect.map(ParkGates, (gates) => makeMyBackend(myHandlers(gates)))
 * ).pipe(Layer.provideMerge(layerParkGates));
 *
 * layer(MyBackendLayer)("MyBackend", (provided) => {
 *   provided.effect("passes the Backend contract", () =>
 *     Backend.use((backend) => verifyBackendContract(backend))
 *   );
 * });
 * ```
 */
export const verifyBackendContract = (
  backend: Backend,
  options?: VerifyOptions
): Effect.Effect<void, ContractViolation, ParkGates> => {
  const context: SyncContext = { clientGroupId: options?.clientGroupId ?? CONTRACT_GROUP };
  const expected = options?.restoredLedger ?? 0;
  return backend.lastMutationIds(context).pipe(
    Effect.mapError(
      (error) =>
        new ContractViolation({
          rule: restoredLedgerRule,
          message: `Backend failed unexpectedly: ${error.message}`,
        })
    ),
    Effect.flatMap((ids) => {
      const reported = ids[CONTRACT_CLIENT] ?? 0;
      if (reported !== expected) {
        return Effect.fail(
          new ContractViolation({
            rule: restoredLedgerRule,
            message: ledgerMismatch("contract group", CONTRACT_CLIENT, expected, reported),
          })
        );
      }
      return Effect.flatMap(ParkGates, (gates) => {
        const harness = makeHarness(
          backend,
          gates,
          options ?? {},
          expected,
          options?.restoredPeerLedger ?? 0
        );
        return Effect.forEach(rules, (rule) => rule(harness), { concurrency: 1, discard: true });
      });
    })
  );
};
