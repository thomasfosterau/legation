/**
 * TabAccounts
 *
 * Several accounts on one device (ADR-0050) for a tab that shares its engine
 * with others: what a tab can ask of the host, whichever tab or worker that is.
 *
 * Tabs share one session, so a tab does not choose an account: it moves to
 * whoever the app's `identity` says is signed in, and says what becomes of the
 * account it takes over from. Each account has a channel of its own, and the
 * host serves the active one's alone, so a tab started for another account is
 * served nothing until it moves too.
 *
 * `ElectedHost.runAccounts` gives a tab these where tabs elect a host, and
 * `ServiceWorkerHost.connect` where a service worker is the host.
 */
import { type Accounts, type Identity, SealError, type Unlock } from "@thomasfosterau/legation";
import { HostRequest } from "@thomasfosterau/legation/internal";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/**
 * What a tab asked of its device's accounts was not done. `IdentityChanged`: someone else signed in
 * meanwhile. `Unanswered`: no host answered. `Failed`: the host tried and could not. The others are
 * `SealError`'s: an account could not be locked, or its unsent work not unlocked.
 */
export class TabAccountsError extends Schema.TaggedError<
  TabAccountsError,
  { readonly brand: unique symbol }
>()("TabAccountsError", {
  reason: Schema.Literals([
    "IdentityChanged",
    "Unanswered",
    "Failed",
    ...SealError.fields.reason.literals,
  ]),
  message: Schema.String,
}) {}

/**
 * Someone else signed in since this tab moved to its account, so it syncs nothing: move it with
 * {@link TabAccounts.switchTo}, or reload it.
 */
export class IdentityChanged extends Schema.TaggedClass<
  IdentityChanged,
  { readonly brand: unique symbol }
>()("IdentityChanged", {}) {
  /** The problem's text. */
  get message(): string {
    return (
      "TabAccounts: the signed-in user changed after this tab started, so it is served nothing. " +
      "Move it to the current account with `switchTo`, or reload it."
    );
  }
}

/** The device's accounts, from a tab. */
export interface TabAccounts {
  /** The accounts this device holds, as `Accounts.Accounts.list`. */
  readonly list: Effect.Effect<ReadonlyArray<Accounts.Account>, TabAccountsError>;
  /**
   * Move this tab, and the host, to whoever `identity` says is signed in **now**: change the app's
   * session first, to `Identity.anonymous` after a sign-out. `last` says what becomes of the account
   * that was active, as `Accounts.Accounts.switchTo` has it.
   *
   * It succeeds once the account is served, by this tab or another. If two tabs move the device at
   * once, the first one's `last` counts. Live reads go on with the new account's rows. Every other
   * tab of the last account is served nothing until it moves too.
   *
   * Where the last account cannot be locked, for want of an unlock method say, it fails with that
   * reason and the account is left as it was: `undecided` names it, until a `switchTo` that keeps it.
   */
  readonly switchTo: (options: {
    readonly last: Accounts.Last;
  }) => Effect.Effect<void, TabAccountsError>;
  /** Delete everything the device holds for an account that is not active, its unsent work included. */
  readonly remove: (identity: Identity.Fingerprint) => Effect.Effect<void, TabAccountsError>;
  /** Sync an open account again once it has new credentials, as `Accounts.Accounts.resume`. */
  readonly resume: (identity: Identity.Fingerprint) => Effect.Effect<void, TabAccountsError>;
  /** The names of the unlock methods this tab's account has. */
  readonly methods: Effect.Effect<ReadonlyArray<string>, TabAccountsError>;
  /**
   * Set an unlock method up for this tab's account, as `Accounts.Accounts.addMethod`. The method is
   * asked here, where it can prompt, and only the key it gives goes to the host.
   */
  readonly addMethod: <Secret>(
    method: Unlock.Method<Secret>,
    secret: Secret
  ) => Effect.Effect<void, TabAccountsError>;
  /** Forget an unlock method of this tab's account, as `Accounts.Accounts.removeMethod`. */
  readonly removeMethod: (name: string) => Effect.Effect<void, TabAccountsError>;
  /** Open what locks sealed for this tab's account, as `Accounts.Accounts.unlock`. */
  readonly unlock: <Secret>(
    method: Unlock.Method<Secret>,
    secret: Secret
  ) => Effect.Effect<Accounts.Unlocked, TabAccountsError>;
  /**
   * The account that never signed out and stands in the way of this tab's, if any: this tab is
   * served nothing until some tab calls {@link TabAccounts.switchTo} with what becomes of it.
   * Starts with the current answer.
   */
  readonly undecided: Stream.Stream<Option.Option<Identity.Fingerprint>>;
}

const Account = Schema.Struct({
  identity: Schema.String,
  state: Schema.Literals(["active", "open", "locked"]),
  sync: Schema.optionalKey(Schema.Literals(["syncing", "refused"])),
  sealed: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        methods: Schema.Array(Schema.Struct({ name: Schema.String, params: Schema.String })),
        hasUnsent: Schema.Boolean,
        hasRows: Schema.Boolean,
      })
    )
  ),
});

/** Why the host did not do it: a request's own failure carries no reason. */
const Refused = Schema.TaggedStruct("Refused", {
  reason: TabAccountsError.fields.reason,
  message: Schema.String,
});
const DoneOrRefused = Schema.Union([Schema.TaggedStruct("Done", {}), Refused]);

const WrappingKey = Schema.Uint8ArrayFromBase64;

const Joined = Schema.Union([
  Schema.TaggedStruct("Joined", {}),
  Schema.TaggedStruct("Undecided", { last: Schema.String }),
  Schema.TaggedStruct("IdentityChanged", {}),
  /** The active account, `last`, could not be locked. */
  Schema.TaggedStruct("NotLocked", {
    last: Schema.String,
    reason: TabAccountsError.fields.reason,
    message: Schema.String,
  }),
]);
/** What a worker answers a tab that asks to be served its account. */
export type Joined = typeof Joined.Type;

/** The host-request kinds behind {@link TabAccounts}. */
export const requests = {
  /** {@link TabAccounts.list}. */
  list: HostRequest.single("accounts/list", {
    request: HostRequest.NoInput,
    response: Schema.Array(Account),
  }),
  /** {@link TabAccounts.remove}. */
  remove: HostRequest.single("accounts/remove", {
    request: Schema.Struct({ identity: Schema.String }),
    response: HostRequest.Done,
  }),
  /** {@link TabAccounts.resume}. */
  resume: HostRequest.single("accounts/resume", {
    request: Schema.Struct({ identity: Schema.String }),
    response: HostRequest.Done,
  }),
  /** {@link TabAccounts.methods}. */
  methods: HostRequest.single("accounts/methods", {
    request: HostRequest.NoInput,
    response: Schema.Array(Schema.String),
  }),
  /** {@link TabAccounts.addMethod}: the key as the method gave it, and as it gave it again. */
  addMethod: HostRequest.single("accounts/addMethod", {
    request: Schema.Struct({
      identity: Schema.String,
      name: Schema.String,
      params: Schema.String,
      key: WrappingKey,
      again: WrappingKey,
    }),
    response: DoneOrRefused,
  }),
  /** {@link TabAccounts.removeMethod}. */
  removeMethod: HostRequest.single("accounts/removeMethod", {
    request: Schema.Struct({ identity: Schema.String, name: Schema.String }),
    response: DoneOrRefused,
  }),
  /** {@link TabAccounts.unlock}: the key the method gives for each of the params it kept. */
  unlock: HostRequest.single("accounts/unlock", {
    request: Schema.Struct({
      identity: Schema.String,
      name: Schema.String,
      keys: Schema.Array(Schema.Struct({ params: Schema.String, key: WrappingKey })),
    }),
    response: Schema.Union([
      Schema.TaggedStruct("Unlocked", { released: Schema.Int, isPartly: Schema.Boolean }),
      Refused,
    ]),
  }),
  /** Be served `identity`'s account, moving the device to it: a service worker's alone. */
  join: HostRequest.single("accounts/join", {
    request: Schema.Struct({
      identity: Schema.String,
      last: Schema.optionalKey(Schema.Literals(["lock", "keep"])),
    }),
    response: Joined,
  }),
};

/** What a host's own accounts failed with, as {@link TabAccounts} reports it. */
export const failureOf = (error: { readonly message: string }): TabAccountsError =>
  new TabAccountsError({
    reason: Schema.is(SealError)(error) ? error.reason : "Failed",
    message: error.message,
  });

const refusedAs = (error: { readonly message: string }) => {
  const { reason, message } = failureOf(error);
  return { _tag: "Refused", reason, message } as const;
};

const OTHER_ACCOUNT = {
  _tag: "Refused",
  reason: "IdentityChanged",
  message: "TabAccounts: this tab's account is not the one the device serves",
} as const;

/** Host-side handlers for the kinds every host of several accounts serves. */
export const handlers = (
  accounts: Pick<
    Accounts.Accounts,
    "list" | "remove" | "resume" | "methods" | "addMethod" | "removeMethod" | "unlock"
  >
): ReadonlyArray<HostRequest.Handler> => {
  /** A tab asks about its own account, which may no longer be the active one. */
  const own = <A>(
    identity: Identity.Fingerprint,
    act: Effect.Effect<A, { readonly message: string }>
  ) =>
    Effect.flatMap(accounts.list, (all) =>
      Array.some(all, (account) => account.state === "active" && account.identity === identity)
        ? Effect.catch(act, (error) => Effect.succeed(refusedAs(error)))
        : Effect.succeed(OTHER_ACCOUNT)
    );
  return [
    HostRequest.handler(requests.list, () => accounts.list),
    HostRequest.handler(requests.remove, ({ identity }) =>
      Effect.as(accounts.remove(identity), {})
    ),
    HostRequest.handler(requests.resume, ({ identity }) =>
      Effect.as(accounts.resume(identity), {})
    ),
    HostRequest.handler(requests.methods, () => accounts.methods),
    HostRequest.handler(requests.addMethod, ({ identity, name, params, key, again }) =>
      own(
        identity,
        Effect.as(
          accounts.addMethod(
            {
              name,
              enrol: () => Effect.succeed({ params, key: Redacted.make(key) }),
              open: () => Effect.succeed(Redacted.make(again)),
            },
            undefined
          ),
          { _tag: "Done" } as const
        )
      )
    ),
    HostRequest.handler(requests.removeMethod, ({ identity, name }) =>
      own(identity, Effect.as(accounts.removeMethod(name), { _tag: "Done" } as const))
    ),
    HostRequest.handler(requests.unlock, ({ identity, name, keys }) =>
      own(
        identity,
        Effect.map(
          accounts.unlock(
            {
              name,
              enrol: () => Effect.fail(noKey),
              open: (_secret, params) =>
                Array.findFirst(keys, (given) => given.params === params).pipe(
                  Option.match({
                    onNone: () => Effect.fail(noKey),
                    onSome: ({ key }) => Effect.succeed(Redacted.make(key)),
                  })
                ),
            },
            undefined
          ),
          (unlocked) => ({ _tag: "Unlocked", ...unlocked }) as const
        )
      )
    ),
  ];
};

const noKey = new SealError({
  reason: "Refused",
  message: "TabAccounts: the tab sent no key for this",
});

/** A host request's failure, as {@link TabAccounts} reports it. */
export const errorOf = ({ reason, message }: HostRequest.HostRequestError): TabAccountsError =>
  new TabAccountsError({ reason: reason === "Unanswered" ? reason : "Failed", message });

/** The unlock methods of `identity`'s account, asked of a host over `requester`. */
export const unlockingOver = (
  { request }: HostRequest.Requester,
  identity: Effect.Effect<Identity.Fingerprint>
): Pick<TabAccounts, "methods" | "addMethod" | "removeMethod" | "unlock"> => {
  const done = <A extends { readonly _tag: string }>(
    asked: Effect.Effect<A | typeof Refused.Type, HostRequest.HostRequestError>
  ) =>
    Effect.flatMap(Effect.mapError(asked, errorOf), (answer) => {
      if (!Schema.is(Refused)(answer)) return Effect.succeed(answer);
      const { reason, message } = answer;
      return Effect.fail(new TabAccountsError({ reason, message }));
    });
  return {
    methods: Effect.mapError(request(requests.methods, {}), errorOf),
    addMethod: Effect.fn("legation-browser/TabAccounts.addMethod")(function* (method, secret) {
      const own = yield* identity;
      const { key, params } = yield* Effect.mapError(method.enrol(secret), failureOf);
      const again = yield* Effect.mapError(method.open(secret, params), failureOf);
      yield* done(
        request(requests.addMethod, {
          identity: own,
          name: method.name,
          params,
          key: Redacted.value(key),
          again: Redacted.value(again),
        })
      );
    }),
    removeMethod: (name) =>
      Effect.flatMap(identity, (own) =>
        Effect.asVoid(done(request(requests.removeMethod, { identity: own, name })))
      ),
    unlock: Effect.fn("legation-browser/TabAccounts.unlock")(function* (method, secret) {
      const own = yield* identity;
      const all = yield* Effect.mapError(request(requests.list, {}), errorOf);
      const kept = Array.flatMap(all, (account) =>
        account.identity === own
          ? Array.flatMap(account.sealed ?? [], ({ methods }) =>
              Array.filter(methods, ({ name }) => name === method.name)
            )
          : []
      );
      const keys = yield* Effect.forEach(
        kept,
        ({ params }) =>
          Effect.map(Effect.mapError(method.open(secret, params), failureOf), (key) => ({
            params,
            key: Redacted.value(key),
          })),
        { concurrency: 1 }
      );
      const { released, isPartly } = yield* done(
        request(requests.unlock, { identity: own, name: method.name, keys })
      );

      return { released, isPartly };
    }),
  };
};
