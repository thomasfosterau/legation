/**
 * Accounts
 *
 * Several accounts on one device, each with its own replica, and one Client
 * that moves between them (ADR-0050):
 *
 * ```ts
 * const accounts = yield* Accounts.open({ identity, transport: { url }, unlockWith: "none" });
 * const { client } = yield* Client.make({ nodes, mutations, accounts });
 * yield* accounts.switchTo(work, { last: "keep" });
 * ```
 *
 * The replicas share one `KeyValueStore`, each under its own key prefix, client
 * id and client group. An account is **active** (the one the Client reads),
 * **open** (its replica kept as it is, not read) or **locked** (its unsent work
 * sealed, nothing else left). Only {@link Accounts.remove} deletes unsent work.
 *
 * A lock encrypts what was not sent, and leaves no key to it on the device: one
 * of the account's unlock methods opens it again (`Unlock`).
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { KeyValueStore } from "effect/persistence";
import { AtomicKeyValue } from "./AtomicKeyValue.js";
import type { AttachedEngine, Last, Replicas, ResetOptions, ResetOutcome } from "./ClientEngine.js";
import * as ClientStore from "./ClientStore.js";
import type { ClientViewError } from "./ClientView.js";
import * as Collection from "./Collection.js";
import * as Defined from "./Defined.js";
import { SealError, StoreError } from "./Errors.js";
import * as Identity from "./Identity.js";
import {
  all,
  type Book,
  BOOK_KEY,
  type Enrolment,
  isOf,
  type Kept,
  read,
  replacing,
  type SealedWork,
  type Sealing,
  withOther,
  without,
  written,
} from "./internal/AccountBook.js";
import * as AccountLock from "./internal/AccountLock.js";
import * as OpenAccounts from "./internal/OpenAccounts.js";
import * as Problems from "./Problems.js";
import * as Quarantine from "./internal/Quarantine.js";
import * as ReplicaSeal from "./internal/ReplicaSeal.js";
import * as Seal from "./internal/Seal.js";
import * as SharedRows from "./internal/SharedRows.js";
import * as SwitchedStore from "./internal/SwitchedStore.js";
import type { NodeRegistry } from "./Node.js";
import { ClientGroupId, type SharedPullRequest, type SharedPullResponse } from "./Protocol.js";
import * as RpcTransport from "./RpcTransport.js";
import * as Transport from "./Transport.js";
import * as SharedPullHttp from "./SharedPullHttp.js";
import type * as Unlock from "./Unlock.js";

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
  /**
   * Whether an open account syncs ({@link Options.syncOpen}). `"refused"` once the server did not
   * accept its credentials: nothing is sent for it until {@link Accounts.resume}. Absent where it is
   * not synced, as it is the active account, or was never pulled with that option set.
   */
  readonly sync?: "syncing" | "refused";
  /**
   * What locks sealed for it and nobody has unlocked since. An account that signs in again is active
   * without it, until {@link Accounts.unlock}.
   */
  readonly sealed?: ReadonlyArray<SealedAccount>;
}

/** What one lock sealed. */
export interface SealedAccount {
  /** The unlock methods that open it, each by itself, with what they keep beside their secret. */
  readonly methods: ReadonlyArray<{ readonly name: string; readonly params: string }>;
  /** `false` where there was no unsent work, and it only brings the unlock methods back. */
  readonly hasUnsent: boolean;
  /** Whether the synced rows are there too, for as long as nothing was pulled since the lock. */
  readonly hasRows: boolean;
}

/** The account a transport is opened for. */
export interface Connecting {
  readonly identity: Identity.Fingerprint;
  /** The account's own client group: the transport's pokes must be for it. */
  readonly clientGroupId: ClientGroupId;
}

/** How a device keeps public rows once for every account ({@link Options.shared}). */
export interface Shared {
  /** The app's nodes: those declared `shared` are kept so. */
  readonly nodes: Pick<NodeRegistry, "collections">;
  /**
   * The server's shared pull route, or a carrier of shared pulls. A request to the route carries no
   * credentials, and nor may a carrier's: the answer is stored for everyone who uses the device.
   */
  readonly pull:
    | { readonly url: string }
    | ((request: SharedPullRequest) => Effect.Effect<SharedPullResponse, Transport.CallError>);
  /**
   * Whether a lock deletes the public rows too. By default they stay, for the next account to read
   * offline, and **show whoever uses the browser next which public rows were looked at here**.
   */
  readonly clearedByLock?: boolean;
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
   * The unlock methods the app offers, which a lock seals an account's unsent work with, or
   * `"none"`: a lock then sets that work aside in plain text, for anyone at the browser to read.
   *
   * With methods, an account must have one before it can be locked with unsent work
   * ({@link Accounts.addMethod}). The signed-out replica belongs to nobody who could hold a key, so
   * what is set aside of it is always plain text.
   */
  readonly unlockWith: Array.NonEmptyReadonlyArray<Unlock.Method<never>> | "none";
  /**
   * What a lock keeps, sealed. `"unsent"`, the default, is the unsent work alone, and the account's
   * synced rows are pulled again once it is back. `"everything"` keeps those too, so that an
   * unlocked account can be read offline and its next pull is a patch, at the cost of encrypting
   * them as someone signs out. An account with no unlock method keeps none of them.
   *
   * Rows pulled since the lock stand over the kept ones, so unlock before the account syncs.
   */
  readonly lockedKeeps?: "unsent" | "everything";
  /**
   * How long a sign-out may first try to send what is unsent, so that there is less to seal and to
   * lose with a key. Unset, it does not try. It gives up where a request fails.
   *
   * It sends with the session there is, so with this set, sign out here **before** ending the
   * session. A switch to another user does not try: by then the session may already be theirs.
   */
  readonly sendBeforeSignOut?: Duration.Input;
  /**
   * The server connection, opened for one account at a time and again at each switch: `{ url }` for
   * the standard one, or a function that builds a carrier with that account's credentials and
   * client group. Unset, the Client is offline.
   */
  readonly transport?:
    | { readonly url: string }
    | ((account: Connecting) => Effect.Effect<Transport.ClientTransport, never, Scope.Scope>);
  /**
   * Sync the accounts that are open and not active too, each over the connection this gives for it.
   * Unset, they are not synced until they are active again.
   *
   * The connection must carry **that account's own credentials**, whoever the browser's session is
   * for: a bearer token per account, or a cookie per account limited by `Path` to a URL of its own.
   * Where they are missing or out of date the server must refuse them (`Unauthorized`), as
   * `SyncServer` does when its `IdentityResolver` names nobody. A server that answers as for
   * someone signed out empties the account's replica.
   *
   * An account is pulled for the reads it was last pulled for while it was active.
   */
  readonly syncOpen?: (
    account: Connecting
  ) => Effect.Effect<Transport.ClientTransport, never, Scope.Scope>;
  /**
   * Keep the public rows of the nodes declared `shared` once on the device, for every account, in a
   * replica of their own that only shared pulls fill (ADR-0032). Unset, each account keeps its own
   * copy. The server must answer shared pulls.
   *
   * An account pulls such a collection for itself where the server says that it may see other rows
   * than the public, or will not share it, and once it has written to it, until both copies agree
   * again. What only a server handler writes, and the local one does not, arrives as other people's
   * changes do.
   */
  readonly shared?: Shared;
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

/** What {@link Accounts.unlock} did. */
export interface Unlocked {
  /** How many unsent mutations are pending again. */
  readonly released: number;
  /** Whether something is still sealed, by methods or secrets other than this one. */
  readonly isPartly: boolean;
}

/** The accounts of a device: pass it to `Client.make({ accounts })`. */
export interface Accounts {
  /** The accounts this device holds. The signed-out replica is one, under `Identity.anonymous`. */
  readonly list: Effect.Effect<ReadonlyArray<Account>>;
  /**
   * Make `identity` the active account, creating its replica if it has none here. `last` says what
   * becomes of the account it takes over from, and has no default: `"keep"` leaves its replica open
   * for a switch back without a pull, `"lock"` seals its unsent work and drops the rest. It is not
   * consulted when leaving the signed-out replica, which `keepAnonymous` decides.
   *
   * A lock fails with a {@link SealError}, having changed nothing, where there is unsent work and
   * nothing to seal it with.
   *
   * What `Client.reset` says of live reads holds here: open them again after a switch. Needs the
   * Client, or the engine, to have been built over these accounts.
   */
  readonly switchTo: (
    identity: Identity.Fingerprint,
    options: { readonly last: Last }
  ) => Effect.Effect<ResetOutcome, ClientViewError | SealError>;
  /** Lock the active account and go on signed out. */
  readonly signOut: Effect.Effect<ResetOutcome, ClientViewError | SealError>;
  /** The names of the unlock methods the active account has. */
  readonly methods: Effect.Effect<ReadonlyArray<string>>;
  /**
   * Set an unlock method up for the active account, in place of the one of its name. The method is
   * asked for its key twice, and counts only if the second opens what the first sealed.
   *
   * The key it gives is kept on the device in plain text until a lock, which is what lets a sign-out
   * work offline and ask for nothing.
   */
  readonly addMethod: <Secret>(
    method: Unlock.Method<Secret>,
    secret: Secret
  ) => Effect.Effect<void, SealError | StoreError>;
  /** Forget an unlock method of the active account. What a past lock sealed still opens with it. */
  readonly removeMethod: (name: string) => Effect.Effect<void, StoreError>;
  /**
   * Open what locks sealed for the active account, with any one method it had then. Its unsent work
   * is pending again and its methods are back, all without a connection. Switch to the account
   * first. A local row written since the lock stands over the sealed one of the same id.
   *
   * Fails as `Refused` where the secret opens nothing, and as `Altered` where a sealed record was
   * changed, with everything left as it was.
   */
  readonly unlock: <Secret>(
    method: Unlock.Method<Secret>,
    secret: Secret
  ) => Effect.Effect<Unlocked, ClientViewError | SealError>;
  /**
   * Delete everything this device holds for an account, its unsent work and set-aside files
   * included. Nothing else deletes unsent work.
   */
  readonly remove: (
    identity: Identity.Fingerprint
  ) => Effect.Effect<void, StoreError | AccountActive>;
  /** Sync an open account again, after its credentials were refused and it has new ones. */
  readonly resume: (identity: Identity.Fingerprint) => Effect.Effect<void>;
  /** The active account's store, whichever that is. */
  readonly store: ClientStore.ClientStore;
  /** The active account's connection. */
  readonly transport: Transport.ClientTransport;
  /** {@inheritDoc Options.keepAnonymous} */
  readonly keepAnonymous: boolean;
  /** What an engine built without a Client takes as `ClientEngineOptions.accounts`. */
  readonly replicas: Replicas;
}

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
  Array.some(all(book), usesPrefixOf(base, identity, nth))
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

const isLock = (step: Step) => Predicate.isTagged(step, "Move") && step.last === "lock";

const unattached = new StoreError({
  message: "Accounts: no Client has been made over these accounts yet",
});

const notOffered = (name: string) =>
  new SealError({
    reason: "NotOffered",
    message: `Accounts: "${name}" is not among \`unlockWith\`, or nobody is signed in to use it`,
  });

/** What {@link Account.sealed} says of `kept`. */
const sealedOf = ({ sealed = [] }: Kept): Pick<Account, "sealed"> =>
  Array.isReadonlyArrayEmpty(sealed)
    ? {}
    : {
        sealed: Array.map(sealed, ({ methods, hasUnsent, hasRows = false }) => ({
          methods: Array.map(methods, ({ name, params }) => ({ name, params })),
          hasUnsent,
          hasRows,
        })),
      };

/** A seal's failure as the engine's reset carries it. */
const asStoreError = (error: SealError | StoreError): StoreError =>
  Predicate.isTagged(error, "SealError")
    ? new StoreError({ message: error.message, cause: error })
    : error;

/** The seal's failure a reset carried, as itself. */
const unwrapped = (error: ClientViewError): ClientViewError | SealError =>
  Predicate.isTagged(error, "StoreError") && Schema.is(SealError)(error.cause)
    ? error.cause
    : error;

const isStoreFailure = (cause: unknown) =>
  new StoreError({ message: "Accounts: the device's list of accounts could not be used", cause });

/**
 * Open the accounts this device holds in the `KeyValueStore` in context, with `options.identity`
 * the active one. A single replica already there is kept in place, as the account it is stamped for.
 *
 * A lock that was cut short is finished first, whoever `options.identity` is.
 */
export const open: (
  options: Options
) => Effect.Effect<
  Accounts,
  StoreError | AccountUndecided | SealError,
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
  if (options.unlockWith !== "none" && options.unlockWith.length === 1) {
    const [{ name: method, needsAnother = false }] = options.unlockWith;
    if (needsAnother) yield* Problems.report(new Problems.UnlockMethodAlone({ method }));
  }

  const save = (book: Book) =>
    shared.set(BOOK_KEY, written(book)).pipe(Effect.mapError(isStoreFailure));
  const locks = AccountLock.make({
    device,
    atomic,
    base,
    bookOp: (book) => ({ _tag: "Set", key: base + BOOK_KEY, value: written(book) }),
  });

  // A replica kept under the account's own prefix before there was a list of them.
  const unlisted = Effect.fnUntraced(function* (identity: Identity.Fingerprint) {
    const prefix = prefixFor(base, identity);
    const stamp = yield* KeyValueStore.prefix(device, prefix).get(Quarantine.IDENTITY_KEY);

    return stamp === identity
      ? Option.some<Kept>({ identity, prefix, ...(yield* freshIds), isLocked: false })
      : Option.none<Kept>();
  }, Effect.mapError(isStoreFailure));
  const listing = (book: Book, identity: Identity.Fingerprint): Effect.Effect<Book, StoreError> =>
    Array.some(all(book), (kept) => isOf(identity)(kept) || usesPrefixOf(base, identity)(kept))
      ? Effect.succeed(book)
      : Effect.map(
          unlisted(identity),
          Option.match({ onNone: () => book, onSome: (kept) => withOther(book, kept) })
        );

  // Before there is a list, the one replica is its stamp's, or the first account's when it has none.
  const load = Effect.gen(function* () {
    const raw = yield* shared.get(BOOK_KEY);
    if (raw !== undefined) return yield* read(raw);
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
  const replicaSeal = ReplicaSeal.make({
    device,
    base,
    keyOf: AccountLock.recordKey,
    storeOf,
    ...Defined.fields({ storeVersion: options.limits?.storeVersion }),
  });
  const hasRows = options.lockedKeeps === "everything";

  const publicReplica = yield* Effect.transposeOption(
    Option.map(Option.fromUndefinedOr(options.shared), ({ nodes, pull }) =>
      Effect.map(
        storeOf(`${base}public/`, Identity.anonymous),
        (store): SharedRows.PublicReplica => ({
          collections: Array.map(
            Array.filter([...nodes.collections.values()], Collection.isShared),
            ({ name }) => name
          ),
          store,
          pull:
            "url" in pull
              ? SharedPullHttp.sharedPull({ url: pull.url, credentials: "omit" })
              : pull,
        })
      )
    )
  );
  const clearPublic =
    options.shared?.clearedByLock === true && Option.isSome(publicReplica)
      ? SharedRows.clear(publicReplica.value)
      : Effect.void;

  /** Finish an unlock: put its rows in place, if none were pulled since, and delete what was sealed. */
  const restoreRows = Effect.fnUntraced(function* (kept: Kept) {
    const { restoring = [], ...done } = kept;
    // The last lock's rows are the newest: once they are in place, no others are.
    yield* Effect.forEach(Array.reverse(restoring), (sealing) => replicaSeal.open(kept, sealing), {
      concurrency: 1,
      discard: true,
    });
    yield* locks.erase(kept.identity, restoring);

    return done;
  });

  const attached = yield* Ref.make(Option.none<AttachedEngine>());
  const besideNow = Effect.map(
    Ref.get(attached),
    Option.map(({ beside }) => beside)
  );

  const setAside = Effect.fnUntraced(function* (kept: Kept) {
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
      Array.some(book.others, isOf(next)) ? { _tag: "Move", last: "keep" } : { _tag: "Upgrade" }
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

  /** Whether the active account has work the server has not had, here or beside the replica. */
  const hasUnsent = Effect.fnUntraced(function* ({ prefix, identity }: Kept) {
    const store = yield* storeOf(prefix, identity);
    if ((yield* store.pendingCount) > 0) return true;
    if (Array.isReadonlyArrayNonEmpty(yield* store.listLocalCollections)) return true;
    const beside = yield* besideNow;

    return Option.isSome(beside) ? yield* beside.value.unsent.exists(identity) : false;
  });

  /** Whether locking `kept` seals its work, or sets it aside as it is. */
  const isSealing = (kept: Kept) =>
    kept.identity !== Identity.anonymous &&
    (options.unlockWith !== "none" || kept.locking !== undefined);

  /** Fails if the active account would have to be sealed and cannot be. */
  const checkLock = Effect.fnUntraced(function* (kept: Kept) {
    if (!isSealing(kept) || kept.locking !== undefined) return;
    if (Array.isReadonlyArrayEmpty(kept.methods ?? [])) {
      yield* Effect.filterOrFail(
        hasUnsent(kept),
        (isUnsent) => !isUnsent,
        () => AccountLock.noMethod(kept.identity)
      );
      return;
    }
    yield* locks.begin(kept, { hasUnsent: true, hasRows, clientId: kept.clientId }).pipe(
      Effect.catchTag("SealError", (error) =>
        Effect.fail(
          new SealError({
            reason: error.reason,
            message: error.message,
            identity: kept.identity,
            cause: error,
          })
        )
      )
    );
  });

  /**
   * Seal the synced rows where the lock is to keep them. They replace the ones of a lock before it,
   * which nobody opened.
   */
  const sealRows = Effect.fnUntraced(function* (kept: Kept, sealing: Sealing) {
    const { sealed = [], identity } = kept;
    const isThis = ({ id }: SealedWork) => id === sealing.id;
    if (!Array.some(sealed, (work) => isThis(work) && work.hasRows === true)) return kept;
    const isKept = yield* replicaSeal.seal(kept, sealing);
    if (!isKept) {
      const rowless = Array.map(sealed, (work) =>
        isThis(work) ? { ...work, hasRows: false } : work
      );
      return { ...kept, sealed: rowless };
    }
    const [older, rest] = Array.partition(sealed, (work) =>
      !isThis(work) && work.hasRows === true ? Result.succeed(work) : Result.fail(work)
    );
    yield* Effect.forEach(older, (work) => replicaSeal.erase(identity, work), {
      concurrency: 1,
      discard: true,
    });
    const [standing, empty] = Array.partition(older, (work) =>
      work.hasUnsent ? Result.succeed({ ...work, hasRows: false }) : Result.fail(work)
    );
    yield* locks.erase(identity, empty);

    return { ...kept, sealed: [...standing, ...rest] };
  });

  /** Do what a lock has left to do, and give the account without the data key. */
  const finishLock = Effect.fnUntraced(function* (begun: Kept, sealing: Sealing) {
    // Copied before the replica is emptied.
    const kept = yield* sealRows(begun, sealing);
    const quarantined = yield* setAside(kept);
    yield* locks.sealReplica(kept, sealing);
    const beside = yield* besideNow;
    if (Option.isSome(beside)) yield* locks.sealBeside(kept, sealing, beside.value);

    const done = AccountLock.forgetSealing(kept);
    const owed = [...(kept.besideOwed ?? []), sealing];
    return { kept: Option.isSome(beside) ? done : { ...done, besideOwed: owed }, quarantined };
  });

  const lock = Effect.fnUntraced(function* (book: Book) {
    yield* clearPublic;
    const from = yield* restoreRows(book.active);
    if (from.locking !== undefined) return yield* finishLock(from, from.locking);
    if (!isSealing(from) || Array.isReadonlyArrayEmpty(from.methods ?? [])) {
      if (isSealing(from) && (yield* hasUnsent(from)))
        return yield* AccountLock.noMethod(from.identity);
      const { methods: _methods, ...kept } = from;
      return { kept, quarantined: yield* setAside(from) };
    }
    const beside = yield* besideNow;
    const begun = yield* locks.begin(from, {
      // What is beside the replica is not known before there is an engine.
      hasUnsent: Option.isNone(beside) || (yield* hasUnsent(from)),
      hasRows,
      clientId: (yield* freshIds).clientId,
    });
    yield* locks.saveBegun({ ...book, active: begun.kept }, begun);
    return yield* finishLock(begun.kept, begun.sealing);
  });

  /** Lock or keep the active account, and put `active` in its place. */
  const leave = Effect.fnUntraced(function* (book: Book, active: Kept, last: Last) {
    const from = book.active;
    if (last === "lock") {
      const { kept, quarantined } = yield* lock(book);
      return { left: { ...kept, isLocked: true }, quarantined };
    }
    const left = from.identity === Identity.anonymous ? yield* takeUnsent(book, active) : from;

    return { left, quarantined: 0 };
  });

  /**
   * Stay with the active account. A lock of it that was cut short is finished at a start, and undone
   * where the app goes back to the account within the session.
   */
  const stay = Effect.fnUntraced(function* (book: Book, isStart: boolean) {
    const { active } = book;
    if (active.locking === undefined) return { book, quarantined: 0 };
    if (isStart) yield* clearPublic;
    const { kept, quarantined } = yield* finishLock(active, active.locking);
    if (isStart) return { book: { ...book, active: kept }, quarantined };
    const undone = yield* locks.reopen(kept, active.locking, {
      inPlace: HashSet.empty(),
      beside: yield* besideNow,
      save: (restored) => save({ ...book, active: restored }),
    });

    return { book: { ...book, active: undone }, quarantined: 0 };
  });

  const run = (book: Book, next: Identity.Fingerprint, step: Step, isStart: boolean) =>
    Match.valueTags(step, {
      Stay: () => stay(book, isStart),
      Upgrade: () =>
        Effect.succeed({
          book: { active: { ...book.active, identity: next }, others: book.others },
          quarantined: 0,
        }),
      Move: Effect.fnUntraced(function* ({ last }) {
        const ids = { ...(yield* freshIds), isLocked: false };
        const active: Kept = Option.match(Array.findFirst(book.others, isOf(next)), {
          onNone: () => ({ identity: next, prefix: freePrefix(base, book, next), ...ids }),
          onSome: (kept) => ({ ...kept, isLocked: false }),
        });
        const { left, quarantined } = yield* leave(book, active, last);

        return { book: withOther({ active, others: without(book, next) }, left), quarantined };
      }),
    });

  // The list is written last, so a move that fails or is cut short is made again from the start,
  // with nothing lost: a lock already made is undone by opening the account.
  const enter = Effect.fnUntraced(function* (
    from: Book,
    next: Identity.Fingerprint,
    step: Step,
    { isStart }: { readonly isStart: boolean }
  ) {
    const { book: moved, quarantined } = yield* run(from, next, step, isStart);
    yield* bringOver(moved.active);
    const held = yield* inShared(Quarantine.count(moved.active.prefix, next));
    const active = yield* restoreRows(moved.active);
    const book = { ...moved, active };
    const store = yield* storeOf(active.prefix, next);
    yield* save(book);

    return { book, store, quarantined, released: held };
  });

  const loaded = yield* listing(yield* load, options.identity);
  // Whoever began a lock has already said what becomes of the account.
  const said = loaded.active.locking === undefined ? options.last : "lock";
  const firstStep = yield* stepTo(loaded, options.identity, said);
  if (isLock(firstStep)) yield* checkLock(loaded.active);
  // Before anything moves: a lock replaces the stamp that says whose the one replica was.
  yield* save(loaded);
  const first = yield* enter(loaded, options.identity, firstStep, { isStart: true });
  const books = yield* Ref.make(first.book);
  const current = MutableRef.make(first.store);
  const switched = SwitchedStore.make(() => MutableRef.get(current), first.store);
  const sharedRows = Option.map(publicReplica, (replica) =>
    SharedRows.beside(replica, switched, true)
  );
  // With the store that was put in place, as each account has rows of its own.
  const adoptShared = Option.match(sharedRows, {
    onNone: () => Effect.void,
    onSome: ({ adopt }) => adopt,
  });
  yield* adoptShared;
  // Set while a move has begun and not succeeded: the store in place may be neither account's.
  const isTorn = yield* Ref.make(false);
  // Set while what was unlocked waits for the store to be opened again.
  const isReopening = yield* Ref.make(false);
  const activeNow = Effect.map(Ref.get(books), ({ active }) => active);

  const { syncOpen } = options;
  const openAccounts =
    syncOpen === undefined
      ? undefined
      : yield* OpenAccounts.make({
          connect: syncOpen,
          storeOf,
          book: Ref.get(books),
          sharedBeside: (store) =>
            Effect.transposeOption(
              Option.map(publicReplica, (replica) => {
                const rows = SharedRows.beside(replica, store, false);
                return Effect.as(rows.adopt, rows);
              })
            ),
        });
  /** Sync whichever accounts are open now. */
  const followOpen = openAccounts === undefined ? Effect.void : openAccounts.follow;
  const syncOf = (identity: Identity.Fingerprint): Effect.Effect<Pick<Account, "sync">> =>
    openAccounts === undefined
      ? Effect.succeed({})
      : Effect.map(
          openAccounts.status(identity),
          Option.match({
            onNone: () => ({}),
            onSome: Match.valueTags({
              Syncing: () => ({ sync: "syncing" }) as const,
              Refused: () => ({ sync: "refused" }) as const,
            }),
          })
        );
  /** Have nothing but the caller use an account's replica. */
  const stopOpen = (identity: Identity.Fingerprint) =>
    openAccounts === undefined ? Effect.void : openAccounts.stop(identity);

  // A torn move is not over even for the account it left, whose replica may be half locked.
  const plan: Replicas["plan"] = Effect.fnUntraced(function* (next, { last }: ResetOptions) {
    const book = yield* listing(yield* Ref.get(books), next);
    const step = yield* stepTo(book, next, last).pipe(
      Effect.mapError((error) => new StoreError({ message: error.message, cause: error }))
    );
    const stays = (yield* Ref.get(isReopening)) ? "Upgrade" : "Unchanged";
    const transitions = {
      Stay: (yield* Ref.get(isTorn)) ? "Reset" : stays,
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
        yield* stopOpen(next);
        const entered = yield* enter(book, next, step, { isStart: false });
        MutableRef.set(current, entered.store);
        yield* adoptShared;
        yield* Ref.set(books, entered.book);
        yield* Ref.set(isTorn, false);
        yield* Ref.set(isReopening, false);
        yield* followOpen;

        return { quarantined: entered.quarantined, released: entered.released };
      }).pipe(Effect.mapError(asStoreError))
    );

  /** The active account, where moving to `next` would lock it. */
  const lockedBy = Effect.fnUntraced(function* (
    next: Identity.Fingerprint,
    { last: chosen }: ResetOptions
  ) {
    const book = yield* load;
    const step = yield* Effect.option(stepTo(book, next, chosen));

    return Option.exists(step, isLock) ? Option.some(book.active) : Option.none<Kept>();
  });

  const prepare: Replicas["prepare"] = (next, resetOptions) =>
    lockedBy(next, resetOptions).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: checkLock })),
      Effect.mapError(asStoreError)
    );

  const { sendBeforeSignOut } = options;
  const sendFirst: Replicas["sendFirst"] = Effect.fnUntraced(function* (next, resetOptions) {
    const engine = yield* Ref.get(attached);
    if (sendBeforeSignOut === undefined || next !== Identity.anonymous) return;
    if (Option.isNone(engine) || (yield* Ref.get(isTorn))) return;
    const leaving = yield* Effect.orElseSucceed(lockedBy(next, resetOptions), Option.none<Kept>);
    if (Option.isNone(leaving)) return;
    const { push, beside } = engine.value;
    yield* beside.unsent.send.pipe(
      Effect.andThen(push),
      // A host may be moving accounts where it cannot be interrupted, and the time still counts.
      Effect.interruptible,
      Effect.timeoutOption(sendBeforeSignOut),
      Effect.catch((error) => Effect.logDebug("Accounts: what is unsent is locked instead", error))
    );
  });

  const update = Effect.fnUntraced(function* (book: Book) {
    yield* save(book);
    yield* Ref.set(books, book);
  });

  // What an app keeps beside its replicas is not known until there is an engine, so a lock made as
  // the app started seals it here, before the engine serves anyone.
  const sealOwed = Effect.fnUntraced(function* (kept: Kept, engine: AttachedEngine) {
    yield* Effect.forEach(
      kept.besideOwed ?? [],
      (sealing) => locks.sealBeside(kept, sealing, engine.beside),
      { concurrency: 1, discard: true }
    );
    const { besideOwed: _besideOwed, ...done } = kept;
    yield* update(replacing(yield* Ref.get(books), done));
  });
  const attach: Replicas["attach"] = Effect.fnUntraced(function* (engine) {
    yield* Ref.set(attached, Option.some(engine));
    const owing = Array.filter(all(yield* Ref.get(books)), ({ besideOwed = [] }) =>
      Array.isReadonlyArrayNonEmpty(besideOwed)
    );
    yield* Effect.forEach(owing, (kept) => sealOwed(kept, engine), {
      concurrency: 1,
      discard: true,
    }).pipe(
      Semaphore.withPermit(turn),
      Effect.catch((error) =>
        Effect.logError(
          "Accounts: what a locked account keeps beside its replica is not sealed yet; the next " +
            "start tries again",
          error
        )
      )
    );
  });

  const offers = (name: string) =>
    options.unlockWith !== "none" &&
    Array.some(options.unlockWith, (method: { readonly name: string }) => method.name === name);

  /** Fails unless `identity` is still the active account and may have the method `name`. */
  const checkOffered = (name: string, identity: Identity.Fingerprint) =>
    Effect.flatMap(activeNow, (active) =>
      identity !== Identity.anonymous && active.identity === identity && offers(name)
        ? Effect.void
        : Effect.fail(notOffered(name))
    );

  const addMethod: Accounts["addMethod"] = Effect.fn("legation/Accounts.addMethod")(function* <
    Secret,
  >(method: Unlock.Method<Secret>, secret: Secret): Effect.fn.Return<void, SealError | StoreError> {
    const { name } = method;
    const { identity } = yield* activeNow;
    yield* checkOffered(name, identity);
    const { key, params } = yield* method.enrol(secret);
    const enrolment: Enrolment = { name, params, key: Redacted.value(key) };
    const trial = { id: "trial", identity };
    const sealer = yield* Seal.sealer({ ...trial, key: enrolment.key });
    const again = Redacted.value(yield* method.open(secret, params));
    const opener = yield* Seal.sealer({ ...trial, key: again });
    yield* opener.open(name, yield* sealer.seal(name, enrolment.key));
    yield* Effect.gen(function* () {
      // The method may have taken its time to ask.
      yield* checkOffered(name, identity);
      const book = yield* Ref.get(books);
      const others = Array.filter(book.active.methods ?? [], (held) => held.name !== name);
      yield* update({ ...book, active: { ...book.active, methods: [...others, enrolment] } });
    }).pipe(Semaphore.withPermit(turn));
  });

  const removeMethod: Accounts["removeMethod"] = (name) =>
    Effect.flatMap(Ref.get(books), (book) =>
      update({
        ...book,
        active: {
          ...book.active,
          methods: Array.filter(book.active.methods ?? [], (held) => held.name !== name),
        },
      })
    ).pipe(Semaphore.withPermit(turn));

  /** Every row in place, which stands over a sealed one. */
  const localRowsNow = Effect.fnUntraced(function* () {
    const store = MutableRef.get(current);
    const rows = yield* Effect.forEach(
      yield* store.listLocalCollections,
      (collection) =>
        Effect.map(
          store.listLocalRows(collection),
          Array.map((row) => Quarantine.localRowKey({ collection, row }))
        ),
      { concurrency: 1 }
    );

    return HashSet.fromIterable(Array.flatten(rows));
  });

  const unlock: Accounts["unlock"] = Effect.fn("legation/Accounts.unlock")(function* <Secret>(
    method: Unlock.Method<Secret>,
    secret: Secret
  ) {
    const engine = yield* Effect.flatMap(Ref.get(attached), Effect.fromOption).pipe(
      Effect.mapError(() => unattached)
    );
    const outcome = yield* Semaphore.withPermit(
      turn,
      Effect.gen(function* () {
        const book = yield* Ref.get(books);
        const works = book.active.sealed ?? [];
        // One lock's failure does not keep another's work from its user.
        const [opened, unopened] = Array.partition(
          yield* Effect.forEach(
            works,
            (work) =>
              Effect.result(
                Effect.gen(function* () {
                  const params = Array.findFirst(work.methods, ({ name }) => name === method.name);
                  if (Option.isNone(params)) return yield* AccountLock.refused;
                  const key = yield* method.open(secret, params.value.params);
                  return yield* locks.unwrap(book.active, work, method.name, key);
                })
              ),
            { concurrency: 1 }
          ),
          (result) => result
        );
        if (Array.isReadonlyArrayEmpty(opened)) {
          yield* Effect.forEach(Option.toArray(Array.head(unopened)), Effect.fail, {
            concurrency: 1,
          });
        }
        const beside = Option.some(engine.beside);
        const inPlace = yield* localRowsNow();
        const reopen = (kept: Kept, sealing: Sealing) =>
          locks.reopen(kept, sealing, {
            inPlace,
            beside,
            save: (active) => update({ ...book, active }),
          });
        const active = yield* Effect.reduce(opened, () => book.active, reopen);
        yield* Ref.set(isReopening, Array.isReadonlyArrayNonEmpty(opened));

        return { identity: active.identity, isPartly: Array.isReadonlyArrayNonEmpty(unopened) };
      })
    );
    const { released } = yield* engine.reset(outcome.identity);

    return { released, isPartly: outcome.isPartly };
  });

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
        onNone: () => Effect.fail(unattached),
        onSome: (engine) => Effect.mapError(engine.reset(identity, { last }), unwrapped),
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
              apply(Array.map(entries, ({ key }) => ({ _tag: "Remove", key })))
            ),
    });
  const erase = Effect.fnUntraced(function* (kept: Kept) {
    yield* setAside(kept);
    yield* locks.erase(kept.identity, kept.sealed ?? []);
    yield* Effect.forEach(
      [...(kept.sealed ?? []), ...(kept.restoring ?? [])],
      (work) => replicaSeal.erase(kept.identity, work),
      { concurrency: 1, discard: true }
    );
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
        yield* stopOpen(identity);
        // Set aside in the first replica, by one from before the account had its own.
        yield* inShared(Quarantine.discard(base, identity));
        const [kept, others] = Array.partition(book.others, (other) =>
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
    list: Effect.gen(function* () {
      const { active, others } = yield* Ref.get(books);
      const kepts = yield* Effect.forEach(
        others,
        (kept) =>
          Effect.map(syncOf(kept.identity), (sync): Account => ({
            identity: kept.identity,
            state: kept.isLocked ? "locked" : "open",
            ...sync,
            ...sealedOf(kept),
          })),
        { concurrency: 1 }
      );

      return [{ identity: active.identity, state: "active", ...sealedOf(active) }, ...kepts];
    }),
    switchTo,
    signOut: switchTo(Identity.anonymous, { last: "lock" }),
    methods: Effect.map(activeNow, ({ methods = [] }) => Array.map(methods, ({ name }) => name)),
    addMethod,
    removeMethod,
    unlock,
    remove,
    resume: (identity) =>
      openAccounts === undefined ? Effect.void : openAccounts.resume(identity),
    store: Option.match(sharedRows, { onNone: () => switched, onSome: ({ routed }) => routed }),
    transport: transport === undefined ? Transport.offline : yield* Transport.renewable(connect),
    keepAnonymous,
    replicas: {
      current: activeNow,
      plan,
      move,
      sendFirst,
      prepare,
      attach,
      runSync: Effect.flatMap(
        Ref.get(attached),
        Option.match({
          onNone: () => Effect.void,
          onSome: (engine) =>
            openAccounts === undefined ? Effect.void : openAccounts.run(engine.open),
        })
      ),
      open: {
        engines: openAccounts === undefined ? Effect.succeed([]) : openAccounts.engines,
        failures: openAccounts === undefined ? Stream.empty : openAccounts.failures,
      },
      ...Defined.fields({ shared: Option.getOrUndefined(sharedRows) }),
      resetWith: (reset) =>
        Ref.update(
          attached,
          Option.map(({ discardQuarantine, push, beside, open: openAnother }) => ({
            reset,
            discardQuarantine,
            push,
            beside,
            open: openAnother,
          }))
        ),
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
