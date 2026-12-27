/**
 * Accounts
 *
 * Several accounts on one device, each with its own replica, and one Client
 * that moves between them (ADR-0050):
 *
 * ```ts
 * const accounts = yield* Accounts.open({ identity, transport: { url } });
 * const { client } = yield* Client.make({ nodes, mutations, accounts });
 * yield* accounts.switchTo(work, { last: "keep" });
 * ```
 *
 * The replicas share one `KeyValueStore`, each under its own key prefix, client
 * id and client group. An account is **active** (the one the Client reads),
 * **open** (its replica kept as it is, not read) or **locked** (its unsent work
 * set aside, nothing else left). Only {@link Accounts.remove} deletes unsent work.
 *
 * A locked account's unsent work is plain text for now: a lock keeps it from the
 * next user of the app, not from one who reads the browser's storage.
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue } from "./AtomicKeyValue.js";
import type { Last, Replicas, ResetOptions, ResetOutcome } from "./ClientEngine.js";
import * as ClientStore from "./ClientStore.js";
import type { ClientViewError } from "./ClientView.js";
import * as Defined from "./Defined.js";
import { StoreError } from "./Errors.js";
import * as Identity from "./Identity.js";
import * as Json from "./internal/Json.js";
import * as Quarantine from "./internal/Quarantine.js";
import * as SwitchedStore from "./internal/SwitchedStore.js";
import { ClientGroupId } from "./Protocol.js";
import * as RpcTransport from "./RpcTransport.js";
import * as Transport from "./Transport.js";

export type {
  /** What becomes of an account that never signed out when another takes over. */
  Last,
} from "./ClientEngine.js";

/**
 * Another account was active and never signed out, so the app must say what becomes of it: `last`
 * was left out where the types cannot require it, as at a start.
 */
export class AccountUndecided extends Schema.TaggedError<
  AccountUndecided,
  { readonly brand: unique symbol }
>()("AccountUndecided", {
  /** The fingerprint of the account that never signed out. */
  last: Schema.String,
  message: Schema.String,
}) {}

/** The active account cannot be removed: sign out or switch first. */
export class AccountActive extends Schema.TaggedError<
  AccountActive,
  { readonly brand: unique symbol }
>()("AccountActive", {
  message: Schema.String,
}) {}

/** An account this device holds. */
export interface Account {
  readonly identity: Identity.Fingerprint;
  /** The Client reads the active one; an open one keeps its replica, a locked one its unsent work. */
  readonly state: "active" | "open" | "locked";
}

/** The account a transport is opened for. */
export interface Connecting {
  readonly identity: Identity.Fingerprint;
  /** The account's own client group: the transport's pokes must be for it. */
  readonly clientGroupId: ClientGroupId;
}

/** Options for {@link open}. */
export interface Options {
  /** Who is signed in as the app starts: a fingerprint, or `Identity.anonymous`. */
  readonly identity: Identity.Fingerprint;
  /**
   * What becomes of an account that was active and never signed out, when `identity` is another.
   * Without it, `open` then fails with {@link AccountUndecided}, having changed nothing.
   */
  readonly last?: Last;
  /**
   * The server connection, opened for one account at a time and again at each switch: `{ url }` for
   * the standard one, or a function that builds a carrier with that account's credentials and
   * client group. Unset, the Client is offline.
   */
  readonly transport?:
    | { readonly url: string }
    | ((account: Connecting) => Effect.Effect<Transport.ClientTransport, never, Scope.Scope>);
  /**
   * The ids an app used before it held several accounts, for the replica it already has: with them
   * nothing is pulled again. Every other replica gets random ones, kept beside it.
   */
  readonly clientId?: string;
  /** {@inheritDoc Options.clientId} */
  readonly clientGroupId?: ClientGroupId;
  /** As `Client.MakeOptions.keepAnonymous`: whether a sign-in keeps the signed-out replica. */
  readonly keepAnonymous?: boolean;
  /**
   * The key prefix a single replica was kept under, which everything here goes under too. Defaults
   * to `"legation/"`.
   */
  readonly prefix?: string;
  /** `ClientStore.KeyValueOptions`' limits, for every account's store. */
  readonly limits?: Pick<ClientStore.KeyValueOptions, "journalHighWater" | "storeVersion">;
}

/** The accounts of a device: pass it to `Client.make({ accounts })`. */
export interface Accounts {
  /** The accounts this device holds. The signed-out replica is one, under `Identity.anonymous`. */
  readonly list: Effect.Effect<ReadonlyArray<Account>>;
  /**
   * Make `identity` the active account, creating its replica if it has none here. `last` says what
   * becomes of the account it takes over from, and has no default: `"keep"` leaves its replica open
   * for a switch back without a pull, `"lock"` sets its unsent work aside and drops the rest. It is
   * not consulted when leaving the signed-out replica, which `keepAnonymous` decides.
   *
   * What `Client.reset` says of live reads holds here: open them again after a switch. Needs the
   * Client, or the engine, to have been built over these accounts.
   */
  readonly switchTo: (
    identity: Identity.Fingerprint,
    options: { readonly last: Last }
  ) => Effect.Effect<ResetOutcome, ClientViewError>;
  /** Lock the active account and go on signed out. */
  readonly signOut: Effect.Effect<ResetOutcome, ClientViewError>;
  /**
   * Delete everything this device holds for an account, its unsent work and set-aside files
   * included. Nothing else deletes unsent work.
   */
  readonly remove: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<void, StoreError | AccountActive>;
  /** The active account's store, whichever that is. */
  readonly store: ClientStore.ClientStore;
  /** The active account's connection. */
  readonly transport: Transport.ClientTransport;
  /** {@inheritDoc Options.keepAnonymous} */
  readonly keepAnonymous: boolean;
  /** What an engine built without a Client takes as `ClientEngineOptions.accounts`. */
  readonly replicas: Replicas;
}

const Kept = Schema.Struct({
  identity: Schema.String,
  prefix: Schema.String,
  clientId: Schema.String,
  clientGroupId: ClientGroupId,
  isLocked: Schema.Boolean,
});
/** One account's replica, as the list keeps it. */
type Kept = typeof Kept.Type;

const Book = Schema.Struct({ active: Kept, others: Schema.Array(Kept) });
/** The device's list of accounts, under `accounts` in the shared prefix. */
type Book = typeof Book.Type;

const BookFromJson = Schema.fromJsonString(Book);

const BOOK_KEY = "accounts";

const all = (book: Book): ReadonlyArray<Kept> => [book.active, ...book.others];

const isOf = (identity: Identity.Fingerprint) => (kept: Kept) => kept.identity === identity;

/** The accounts of `book` but `identity`'s. */
const without = (book: Book, identity: Identity.Fingerprint) =>
  Arr.filter(all(book), (kept) => kept.identity !== identity);

/** `book` with `kept` among the ones that are not active, in place of its identity's. */
const withOther = (book: Book, kept: Kept): Book => ({
  active: book.active,
  others: [...Arr.filter(book.others, (other) => other.identity !== kept.identity), kept],
});

const freshIds = Effect.sync(() => ({
  clientId: `client-${crypto.randomUUID()}`,
  clientGroupId: ClientGroupId.make(`group-${crypto.randomUUID()}`),
}));

/** Where an account's replica goes: the `nth` choice, past the ones a sign-in took over. */
const prefixFor = (base: string, identity: Identity.Fingerprint, nth = 1): string =>
  `${base}identity/${Identity.keySegment(identity)}${nth === 1 ? "" : `~${nth}`}/`;

const usesPrefixOf = (base: string, identity: Identity.Fingerprint, nth = 1) => {
  const prefix = prefixFor(base, identity, nth);
  return (kept: Kept) => kept.prefix === prefix;
};

/** The first prefix for `identity` that no other account has. */
const freePrefix = (base: string, book: Book, identity: Identity.Fingerprint, nth = 1): string =>
  Arr.some(all(book), usesPrefixOf(base, identity, nth))
    ? freePrefix(base, book, identity, nth + 1)
    : prefixFor(base, identity, nth);

/** What a move from the active account to another does. */
type Step =
  | { readonly _tag: "Stay" }
  /** The signed-out replica becomes the new account's. */
  | { readonly _tag: "Upgrade" }
  | { readonly _tag: "Move"; readonly last: Last };

const undecided = (last: Identity.Fingerprint) =>
  new AccountUndecided({
    last,
    message:
      "Accounts: another account is active and never signed out; say whether to lock or keep it (`last`)",
  });

const isStoreFailure = (cause: unknown) =>
  new StoreError({ message: "Accounts: the device's list of accounts could not be used", cause });

/**
 * Open the accounts this device holds in the `KeyValueStore` in context, with `options.identity`
 * the active one. A single replica already there is kept in place, as the account it is stamped for.
 */
export const open: (
  options: Options
) => Effect.Effect<
  Accounts,
  StoreError | AccountUndecided,
  KeyValueStore.KeyValueStore | Scope.Scope
> = Effect.fn("legation/Accounts.open")(function* (options: Options) {
  const base = options.prefix ?? "legation/";
  const keepAnonymous = options.keepAnonymous !== false;
  // The atomic batch too, when there is one: `makeKeyValue` looks for it here.
  const kv = yield* Effect.context<KeyValueStore.KeyValueStore>();
  const device = Context.get(kv, KeyValueStore.KeyValueStore);
  const atomic = yield* Effect.serviceOption(AtomicKeyValue);
  const shared = KeyValueStore.prefix(device, base);
  const turn = yield* Semaphore.make(1);

  const save = (book: Book) =>
    shared.set(BOOK_KEY, Json.stringify(book)).pipe(Effect.mapError(isStoreFailure));

  // A replica kept under the account's own prefix before there was a list of them.
  const unlisted = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
    const prefix = prefixFor(base, identity);
    const stamp = yield* KeyValueStore.prefix(device, prefix).get(Quarantine.IDENTITY_KEY);
    return stamp === identity
      ? Option.some<Kept>({ identity, prefix, ...(yield* freshIds), isLocked: false })
      : Option.none<Kept>();
  }, Effect.mapError(isStoreFailure));
  const listing = (book: Book, identity: Identity.Fingerprint): Effect.Effect<Book, StoreError> =>
    Arr.some(all(book), (kept) => isOf(identity)(kept) || usesPrefixOf(base, identity)(kept))
      ? Effect.succeed(book)
      : Effect.map(
          unlisted(identity),
          Option.match({ onNone: () => book, onSome: (kept) => withOther(book, kept) })
        );

  // Before there is a list, the one replica is its stamp's, or the first account's when it has none.
  const load = Effect.gen(function* () {
    const raw = yield* shared.get(BOOK_KEY);
    if (raw !== undefined) return yield* Schema.decodeEffect(BookFromJson)(raw);
    const stamp = yield* shared.get(Quarantine.IDENTITY_KEY);
    const identity = stamp ?? options.identity;
    const own = stamp === undefined ? yield* unlisted(identity) : Option.none<Kept>();
    const active: Kept = {
      identity,
      prefix: Option.match(own, { onNone: () => base, onSome: ({ prefix }) => prefix }),
      ...(yield* freshIds),
      ...Defined.fields({ clientId: options.clientId, clientGroupId: options.clientGroupId }),
      isLocked: false,
    };
    return { active, others: [] };
  }).pipe(Effect.mapError(isStoreFailure));

  /** The store under `prefix`, opened as `identity`'s: opening it as another's sets the last one's work aside. */
  const storeOf = Effect.fnUntraced(function* (prefix: string, identity: Identity.Fingerprint) {
    const store = yield* ClientStore.makeKeyValue({
      ...options.limits,
      prefix,
      identity,
      keepAnonymous,
    }).pipe(Effect.provideContext(kv));
    // One that could not be opened for its identity refuses this, rather than having failed.
    yield* store.getIdentity;
    return store;
  });
  const inShared = Effect.provideContext(kv);

  const lock = Effect.fnUntraced(function* (kept: Kept) {
    yield* storeOf(kept.prefix, Identity.locked);
    return yield* inShared(Quarantine.count(kept.prefix, kept.identity));
  });

  const stepTo = (
    book: Book,
    next: Identity.Fingerprint,
    last?: Last
  ): Effect.Effect<Step, AccountUndecided> => {
    const from = book.active;
    if (from.identity === next) return Effect.succeed({ _tag: "Stay" });
    if (from.identity !== Identity.anonymous) {
      return last === undefined
        ? Effect.fail(undecided(from.identity))
        : Effect.succeed({ _tag: "Move", last });
    }
    if (!keepAnonymous) return Effect.succeed({ _tag: "Move", last: "lock" });
    return Effect.succeed(
      Arr.some(book.others, isOf(next)) ? { _tag: "Move", last: "keep" } : { _tag: "Upgrade" }
    );
  };

  /** What the first replica set aside for an account before it had a replica of its own. */
  const bringOver = ({ prefix, identity }: Kept) =>
    prefix === base
      ? Effect.void
      : inShared(
          Quarantine.move({
            from: { prefix: base, identity },
            to: { prefix, identity },
            rows: true,
          })
        );

  // The person who signs in made the signed-out writes, so they go with them; its rows and local
  // rows stay. Its client id does not outlive them: one sequence of ids cannot be pushed from two
  // replicas.
  const takeUnsent = Effect.fnUntraced(function* (book: Book, to: Kept) {
    const from: Kept = { ...book.active, clientId: (yield* freshIds).clientId };
    yield* save({ ...book, active: from });
    const store = yield* storeOf(from.prefix, from.identity);
    yield* store.quarantinePending(from.identity);
    yield* inShared(Quarantine.move({ from, to, rows: false }));
    return from;
  });

  /** Lock or keep the active account, and put `active` in its place. */
  const leave = Effect.fnUntraced(function* (book: Book, active: Kept, last: Last) {
    const from = book.active;
    if (last === "lock") {
      return { left: { ...from, isLocked: true }, quarantined: yield* lock(from) };
    }
    const left = from.identity === Identity.anonymous ? yield* takeUnsent(book, active) : from;
    return { left, quarantined: 0 };
  });

  const run = (book: Book, next: Identity.Fingerprint, step: Step) =>
    Match.valueTags(step, {
      Stay: () => Effect.succeed({ book, quarantined: 0 }),
      Upgrade: () =>
        Effect.succeed({
          book: { active: { ...book.active, identity: next }, others: book.others },
          quarantined: 0,
        }),
      Move: Effect.fnUntraced(function* ({ last }) {
        const ids = { ...(yield* freshIds), isLocked: false };
        const active: Kept = Option.match(Arr.findFirst(book.others, isOf(next)), {
          onNone: () => ({ identity: next, prefix: freePrefix(base, book, next), ...ids }),
          onSome: (kept) => ({ ...kept, isLocked: false }),
        });
        const { left, quarantined } = yield* leave(book, active, last);
        return { book: withOther({ active, others: without(book, next) }, left), quarantined };
      }),
    });

  // The list is written last, so a move that fails or is cut short is made again from the start,
  // with nothing lost: a lock already made is undone by opening the account.
  const enter = Effect.fnUntraced(function* (from: Book, next: Identity.Fingerprint, step: Step) {
    const { book, quarantined } = yield* run(from, next, step);
    const { active } = book;
    yield* bringOver(active);
    const held = yield* inShared(Quarantine.count(active.prefix, next));
    const store = yield* storeOf(active.prefix, next);
    yield* save(book);
    return { book, store, quarantined, released: held };
  });

  const loaded = yield* listing(yield* load, options.identity);
  const firstStep = yield* stepTo(loaded, options.identity, options.last);
  // Before anything moves: a lock replaces the stamp that says whose the one replica was.
  yield* save(loaded);
  const first = yield* enter(loaded, options.identity, firstStep);
  const books = yield* Ref.make(first.book);
  const current = MutableRef.make(first.store);
  // Set while a move has begun and not succeeded: the store in place may be neither account's.
  const isTorn = yield* Ref.make(false);
  const activeNow = Effect.map(Ref.get(books), ({ active }) => active);

  // A torn move is not over even for the account it left, whose replica may be half locked.
  const plan: Replicas["plan"] = Effect.fnUntraced(function* (next, { last }: ResetOptions) {
    const book = yield* listing(yield* Ref.get(books), next);
    const step = yield* stepTo(book, next, last).pipe(
      Effect.mapError((error) => new StoreError({ message: error.message, cause: error }))
    );
    const transitions = {
      Stay: (yield* Ref.get(isTorn)) ? "Reset" : "Unchanged",
      Upgrade: "Upgrade",
      Move: "Reset",
    } as const;
    return { current: book.active.identity, transition: transitions[step._tag] };
  });

  const move: Replicas["move"] = (next, { last }) =>
    Semaphore.withPermit(
      turn,
      Effect.gen(function* () {
        // The list as it was saved, which a failed move may have got as far as changing.
        const book = yield* listing(yield* load, next);
        const step = yield* stepTo(book, next, last).pipe(
          Effect.mapError((error) => new StoreError({ message: error.message, cause: error }))
        );
        yield* Ref.set(isTorn, true);
        const entered = yield* enter(book, next, step);
        MutableRef.set(current, entered.store);
        yield* Ref.set(books, entered.book);
        yield* Ref.set(isTorn, false);
        return { quarantined: entered.quarantined, released: entered.released };
      })
    );

  const attached = yield* Ref.make(Option.none<Parameters<Replicas["attach"]>[0]>());

  const { transport } = options;
  const connect = Effect.flatMap(activeNow, ({ identity, clientGroupId }) =>
    transport === undefined
      ? Effect.succeed(Transport.offline)
      : "url" in transport
        ? RpcTransport.fromOrigin({ origin: transport.url, clientGroupId })
        : transport({ identity, clientGroupId })
  );

  const switchTo: Accounts["switchTo"] = (identity, { last }) =>
    Effect.flatMap(
      Ref.get(attached),
      Option.match({
        onNone: () =>
          Effect.fail(
            new StoreError({ message: "Accounts: no Client has been made over these accounts yet" })
          ),
        onSome: (engine) => engine.reset(identity, { last }),
      })
    );

  // The first replica's prefix holds every other account's keys too, so what an emptied store
  // leaves, its counters and index, stays there. It holds no rows or writes.
  const sweep = ({ prefix }: Kept): Effect.Effect<void, StoreError> =>
    Option.match(prefix === base ? Option.none() : atomic, {
      onNone: () => Effect.void,
      onSome: ({ apply, readPrefix }) =>
        readPrefix === undefined
          ? Effect.void
          : Effect.flatMap(readPrefix(prefix), (entries) =>
              apply(Arr.map(entries, ({ key }) => ({ _tag: "Remove", key })))
            ),
    });
  const erase = Effect.fnUntraced(function* (kept: Kept) {
    yield* lock(kept);
    const store = yield* storeOf(kept.prefix, Identity.locked);
    yield* store.discardQuarantine(kept.identity);
    yield* sweep(kept);
  });

  const remove: Accounts["remove"] = Effect.fn("legation/Accounts.remove")(function* (identity) {
    yield* Semaphore.withPermit(
      turn,
      Effect.gen(function* () {
        // As it was saved, as a move reads it.
        const book = yield* load;
        if (book.active.identity === identity) {
          return yield* new AccountActive({
            message: "Accounts: the active account cannot be removed; sign out or switch first",
          });
        }
        // Set aside in the first replica, by one from before the account had its own.
        yield* inShared(Quarantine.discard(base, identity));
        const [kept, others] = Arr.partition(book.others, (other) =>
          isOf(identity)(other) ? Result.succeed(other) : Result.fail(other)
        );
        yield* Effect.forEach(kept, erase, { concurrency: 1 });
        const left = { ...book, others };
        yield* save(left);
        yield* Ref.set(books, left);
        return left;
      })
    );
    const engine = yield* Ref.get(attached);
    if (Option.isSome(engine)) yield* engine.value.discardQuarantine(identity);
  });

  return {
    list: Effect.map(Ref.get(books), ({ active, others }) => [
      { identity: active.identity, state: "active" },
      ...Arr.map(others, ({ identity, isLocked }): Account => ({
        identity,
        state: isLocked ? "locked" : "open",
      })),
    ]),
    switchTo,
    signOut: switchTo(Identity.anonymous, { last: "lock" }),
    remove,
    store: SwitchedStore.make(() => MutableRef.get(current), first.store),
    transport: transport === undefined ? Transport.offline : yield* Transport.renewable(connect),
    keepAnonymous,
    replicas: {
      current: activeNow,
      plan,
      move,
      attach: (engine) => Ref.set(attached, Option.some(engine)),
    },
  };
});

/** The store and transport of `accounts`, for an engine built without `Client.make`. */
export const layer = (
  accounts: Accounts
): Layer.Layer<ClientStore.ClientStore | Transport.ClientTransport> =>
  Layer.merge(
    Layer.succeed(ClientStore.ClientStore)(accounts.store),
    Layer.succeed(Transport.ClientTransport)(accounts.transport)
  );
